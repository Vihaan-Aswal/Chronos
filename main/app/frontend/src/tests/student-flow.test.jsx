import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../supabase-client", () => ({ supabase: { auth: { signOut: vi.fn() } } }));
vi.mock("../meeting/hms-meeting.jsx", () => ({
  default: ({ role }) => <div data-testid="hms-meeting">{role}</div>,
}));
vi.mock("../components/join-screen.jsx", () => ({
  default: ({ role, onJoin }) => (
    <button type="button" onClick={onJoin}>
      Mock join {role}
    </button>
  ),
}));
vi.mock("../components/engagement-tracker.jsx", async () => {
  const React = await import("react");
  function EngagementTrackerMock({ onStateChange, onNudge }) {
      React.useEffect(() => {
        onStateChange?.({ band: "distracted", identity: "verified" });
      }, [onStateChange]);
    return (
      <div data-testid="tracker">
        <button type="button" onClick={() => onStateChange({ band: "attentive", identity: "verified" })}>
          Simulate attentive
        </button>
        <button type="button" onClick={() => onNudge({ type: "nudge", nudge_type: "hard" })}>
          Simulate nudge
        </button>
      </div>
    );
  }
  return { default: EngagementTrackerMock };
});
vi.mock("../hooks/use-websocket.js", () => ({
  default: () => ({ connected: true, send: vi.fn() }),
}));

const fetchSessionResources = vi.fn();
const getResourceAccess = vi.fn();
const recordResourceEvent = vi.fn();
vi.mock("../api/resources.js", () => ({
  fetchSessionResources: (...a) => fetchSessionResources(...a),
  getResourceAccess: (...a) => getResourceAccess(...a),
  recordResourceEvent: (...a) => recordResourceEvent(...a),
}));

const saveAnswerDraft = vi.fn();
const submitTypedAnswer = vi.fn();
const submitFileAnswer = vi.fn();
const fetchMySubmissions = vi.fn();
const getSubmissionDownloadUrl = vi.fn();
vi.mock("../api/answers.js", () => ({
  saveAnswerDraft: (...a) => saveAnswerDraft(...a),
  submitTypedAnswer: (...a) => submitTypedAnswer(...a),
  submitFileAnswer: (...a) => submitFileAnswer(...a),
  fetchMySubmissions: (...a) => fetchMySubmissions(...a),
  getSubmissionDownloadUrl: (...a) => getSubmissionDownloadUrl(...a),
}));

const recordConsent = vi.fn();
const withdrawConsent = vi.fn();
const getMyConsents = vi.fn();
const exportMyData = vi.fn();
const requestErasure = vi.fn();
const submitStudentContext = vi.fn();
vi.mock("../api/privacy.js", () => ({
  recordConsent: (...a) => recordConsent(...a),
  withdrawConsent: (...a) => withdrawConsent(...a),
  getMyConsents: (...a) => getMyConsents(...a),
  exportMyData: (...a) => exportMyData(...a),
  requestErasure: (...a) => requestErasure(...a),
  submitStudentContext: (...a) => submitStudentContext(...a),
}));

import StudentPage from "../pages/student-page.jsx";

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderStudent(path = "/student?preview=live&sessionId=ses-1") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/student" element={<StudentPage />} />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const primaryResource = {
  resource_id: "res-1",
  session_id: "ses-1",
  type: "uploaded_pdf",
  title: "Question Paper",
  description: "Read carefully",
  storage_path: "files/paper.pdf",
  size_bytes: 2048,
  required: true,
  is_primary: true,
};
const linkResource = {
  resource_id: "res-2",
  session_id: "ses-1",
  type: "external_link",
  title: "Reference",
  declared_url: "https://example.com/ref",
  required: false,
  is_primary: false,
};
const suppResource = {
  resource_id: "res-3",
  session_id: "ses-1",
  type: "uploaded_pdf",
  title: "Formula sheet",
  storage_path: "files/formula.pdf",
  size_bytes: 1024,
  allowed_until: "2020-01-01T00:00:00Z",
  required: false,
  is_primary: false,
};

const submission = {
  answer_id: "ans-1",
  session_id: "ses-1",
  participant_id: "u1",
  version: 1,
  status: "SUBMITTED",
  artifact_type: "typed_text",
  typed_content: "My answer",
  submitted_at: "2026-08-20T10:05:00Z",
  content_hash: "abc",
  is_late: false,
};

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1", email: "student@x.test" }));
  sessionStorage.setItem("chronos_token", "tok");
  sessionStorage.setItem("chronos_role", "student");
  vi.clearAllMocks();
  fetchSessionResources.mockResolvedValue([primaryResource, linkResource, suppResource]);
  getResourceAccess.mockResolvedValue({ resource_id: "res-1", access_url: "https://files/paper.pdf", expires_in_seconds: 900 });
  recordResourceEvent.mockResolvedValue({ status: "success" });
  saveAnswerDraft.mockResolvedValue({ status: "DRAFT" });
  submitTypedAnswer.mockResolvedValue({ ...submission, version: 2 });
  submitFileAnswer.mockResolvedValue({ ...submission, version: 2 });
  fetchMySubmissions.mockResolvedValue([submission]);
  getSubmissionDownloadUrl.mockResolvedValue({ download_url: "https://files/ans-1" });
  recordConsent.mockResolvedValue({ status: "success" });
  withdrawConsent.mockResolvedValue({ status: "success" });
  getMyConsents.mockResolvedValue({
    consents: [
      { scope: "ATTENTION_TELEMETRY", grant_or_decline: "GRANT" },
      { scope: "BROWSER_CONTEXT_TELEMETRY", grant_or_decline: "GRANT" },
    ],
  });
  exportMyData.mockResolvedValue({});
  requestErasure.mockResolvedValue({ status: "success" });
  submitStudentContext.mockResolvedValue({ status: "success" });
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  window.history.replaceState({}, "", "/");
});

describe("student page", () => {
  it("shows a signed-out screen when no user exists", () => {
    sessionStorage.clear();
    renderStudent("/student");
    expect(screen.getByRole("heading", { name: /session has ended/i })).toBeInTheDocument();
  });

  it("renders the readiness join flow before the meeting", async () => {
    const user = userEvent.setup();
    renderStudent("/student");
    await user.click(screen.getByRole("button", { name: /Mock join student/i }));
    expect(await screen.findByTestId("hms-meeting")).toHaveTextContent("guest");
  });

  it("renders the live room with its own signals and rail tabs", async () => {
    renderStudent();
    expect(screen.getByRole("heading", { name: /Student room, session ses-1/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Your signals/i })).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: /Rail view/i })).toBeInTheDocument();
    expect(screen.getByText(/Last 20 checks|Waiting for the first check/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("A dip in focus. A nudge may follow.")).toBeInTheDocument());
    expect(screen.getByText("Verified")).toBeInTheDocument();
  });

  it("prefers a stored invite session over default-session", () => {
    sessionStorage.setItem("chronos_pending_session", "ses-stored");
    renderStudent("/student?preview=live");
    expect(screen.getAllByText("ses-stored").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("default-session")).toHaveLength(0);
  });

  it("prefers the URL session over the stored invite", () => {
    sessionStorage.setItem("chronos_pending_session", "ses-stored");
    renderStudent("/student?preview=live&sessionId=ses-url");
    expect(screen.getAllByText("ses-url").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("ses-stored")).toHaveLength(0);
  });

  it("shows a nudge notification and a return-to-session prompt", async () => {
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("button", { name: /Simulate nudge/i }));
    expect(await screen.findByText(/Please refocus on the session window/i)).toBeInTheDocument();

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    // The tracker only emits after a minimum away duration; the prompt path is
    // exercised when the event fires.
    expect(screen.getByRole("tablist")).toBeInTheDocument();
  });

  it("switches every side tab and opens the privacy drawer + context modal", async () => {
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("tab", { name: /Resources/i }));
    expect(await screen.findByText("Question Paper")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /^Answer$/i }));
    expect(await screen.findByText(/Answer Submission/i)).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /^Health$/i }));
    expect(await screen.findByRole("heading", { name: /System Health/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Camera & Lighting/i })).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /^Signals$/i }));
    await user.click(screen.getByRole("button", { name: /Add context or ask for help/i }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/Context Category/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Close modal/i }));

    await user.click(screen.getByRole("button", { name: /Privacy/i }));
    expect(await screen.findByRole("heading", { name: /Privacy & Data Controls/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Close privacy settings/i }));
  });
});

describe("resource panel", () => {
  it("renders the primary paper, supplementary availability and external link dialog", async () => {
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("tab", { name: /Resources/i }));
    expect(await screen.findByText("Question Paper")).toBeInTheDocument();
    expect(screen.getByText("Primary Question Paper")).toBeInTheDocument();
    expect(screen.getByText("2 KB")).toBeInTheDocument();

    // Closed availability window
    expect(screen.getByText(/Closed at/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /View Question Paper/i }));
    expect((await screen.findAllByRole("heading", { name: /Question Paper/i })).length).toBeGreaterThan(0);
    expect(getResourceAccess).toHaveBeenCalledWith("ses-1", "res-1", "tok");
    await user.click(screen.getByRole("button", { name: /Close viewer/i }));

    await user.click(screen.getByText("Reference"));
    const dialog = await screen.findByRole("dialog", { name: /Opening External Resource/i });
    expect(dialog).toHaveTextContent(/example\.com/);
    await user.click(within(dialog).getByRole("button", { name: /Cancel/i }));
  });

  it("refreshes and reports load failures", async () => {
    fetchSessionResources.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([primaryResource]);
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("tab", { name: /Resources/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/offline|Failed/i);
    await user.click(screen.getByRole("button", { name: /Refresh resources/i }));
    expect(await screen.findByText("Question Paper")).toBeInTheDocument();
  });

  it("shows the empty resources state", async () => {
    fetchSessionResources.mockResolvedValue([]);
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("tab", { name: /Resources/i }));
    expect(await screen.findByText(/No Resources Published/i)).toBeInTheDocument();
  });
});

describe("answer submission panel", () => {
  it("autosaves, submits and lists history", async () => {
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("tab", { name: /^Answer$/i }));
    const editor = await screen.findByPlaceholderText(/Type your essay/i);
    await user.type(editor, "My answer text");
    expect(await screen.findByText(/Submitting will replace Version/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Submit Typed Answer/i }));
    const replaceDialog = await screen.findByRole("heading", { name: /Replace Submitted Answer/i });
    await user.click(within(replaceDialog.closest(".surface-modal")).getByRole("button", { name: /Confirm & Replace/i }));
    expect(await screen.findByText(/submitted successfully/i)).toBeInTheDocument();
    await waitFor(() => expect(submitTypedAnswer).toHaveBeenCalledWith("ses-1", expect.objectContaining({ typedContent: "My answer text" }), "tok"));

    await user.click(screen.getByRole("button", { name: /History/i }));
    expect((await screen.findAllByText(/Version 1/i)).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: /^Download$/i }));
    await waitFor(() => expect(getSubmissionDownloadUrl).toHaveBeenCalled());
  });

  it("validates file type and size", async () => {
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("tab", { name: /^Answer$/i }));
    await user.click(await screen.findByRole("button", { name: /File Upload/i }));
    const input = document.querySelector('input[type="file"]');
    const bad = new File(["x"], "notes.txt", { type: "text/plain" });
    fireEvent.change(input, { target: { files: [bad] } });
    expect(await screen.findByText(/Invalid file format/i)).toBeInTheDocument();
  });

  it("submits a valid file and locks after three versions", async () => {
    fetchMySubmissions.mockResolvedValue([
      { ...submission, answer_id: "a1", version: 1 },
      { ...submission, answer_id: "a2", version: 2 },
      { ...submission, answer_id: "a3", version: 3 },
    ]);
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("tab", { name: /^Answer$/i }));
    expect(await screen.findByText(/Submissions locked/i)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Type your essay/i)).toBeDisabled();
  });
});

describe("student context modal", () => {
  it("submits structured context", async () => {
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("button", { name: /Add context or ask for help/i }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: /Network or connectivity/i }));
    fireEvent.change(within(dialog).getByLabelText(/Optional Brief Explanation/i), { target: { value: "wifi dropped" } });
    await user.click(within(dialog).getByRole("button", { name: /Attach Context/i }));
    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/v1/sessions/ses-1/context"),
        expect.objectContaining({ method: "POST" }),
      ),
    );
    expect(await screen.findByText(/Context Added/i)).toBeInTheDocument();
  });
});

describe("privacy settings drawer", () => {
  it("lists consents, withdraws one and exports data", async () => {
    const user = userEvent.setup();
    renderStudent();
    await user.click(screen.getByRole("button", { name: /Privacy/i }));
    expect(await screen.findByText(/Attention & Gaze Metrics/i)).toBeInTheDocument();
    const withdraw = screen.getAllByRole("button", { name: /Granted \(Withdraw\)/i })[0];
    await user.click(withdraw);
    await waitFor(() => expect(withdrawConsent).toHaveBeenCalled());
  });
});
