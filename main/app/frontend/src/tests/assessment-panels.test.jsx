import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import ResourcePanel from "../components/assessment/resource-panel.jsx";
import AnswerSubmissionPanel from "../components/assessment/answer-submission-panel.jsx";

const primary = {
  resource_id: "r1",
  type: "uploaded_pdf",
  title: "Exam paper",
  description: "Answer all questions",
  storage_path: "files/exam.pdf",
  size_bytes: 2048,
  required: true,
  is_primary: true,
};
const supp = {
  resource_id: "r2",
  type: "uploaded_image",
  title: "Formula sheet",
  storage_path: "files/formula.png",
  size_bytes: 1024,
  required: false,
  is_primary: false,
};
const link = {
  resource_id: "r3",
  type: "external_link",
  title: "Reference docs",
  declared_url: "https://example.com/docs",
  allowed_domain: "example.com",
  required: false,
  is_primary: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchSessionResources.mockResolvedValue([primary, supp, link]);
  getResourceAccess.mockResolvedValue({
    resource_id: "r1",
    access_url: "blob:preview",
    expires_in_seconds: 900,
  });
  recordResourceEvent.mockResolvedValue({ status: "success", event_id: "evt-1" });
  saveAnswerDraft.mockResolvedValue({ status: "DRAFT" });
  submitTypedAnswer.mockResolvedValue({ answer_id: "a1", version: 1, status: "SUBMITTED" });
  submitFileAnswer.mockResolvedValue({ answer_id: "a2", version: 2, status: "SUBMITTED" });
  fetchMySubmissions.mockResolvedValue([]);
  getSubmissionDownloadUrl.mockResolvedValue({ typed_content: "Stored answer text" });
  window.open = vi.fn();
  HTMLAnchorElement.prototype.click = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("resource panel", () => {
  it("renders primary, supplementary and external resources", async () => {
    render(<ResourcePanel sessionId="s1" token="tok" />);
    expect(await screen.findByText("Exam paper")).toBeInTheDocument();
    expect(screen.getByText("Primary Question Paper")).toBeInTheDocument();
    expect(screen.getByText("Formula sheet")).toBeInTheDocument();
    expect(screen.getByText("Reference docs")).toBeInTheDocument();
    expect(fetchSessionResources).toHaveBeenCalledWith("s1", "tok");
  });

  it("shows the empty state when nothing is published", async () => {
    fetchSessionResources.mockResolvedValue([]);
    render(<ResourcePanel sessionId="s1" />);
    expect(await screen.findByText(/No Resources Published/i)).toBeInTheDocument();
  });

  it("opens an in-app preview and records the open/close events", async () => {
    const user = userEvent.setup();
    render(<ResourcePanel sessionId="s1" token="tok" />);
    await screen.findByText("Exam paper");
    await user.click(screen.getByRole("button", { name: /View Question Paper/i }));
    const dialog = await screen.findByRole("dialog", { name: /Exam paper/i });
    expect(dialog).toBeInTheDocument();
    expect(getResourceAccess).toHaveBeenCalledWith("s1", "r1", "tok");
    expect(recordResourceEvent).toHaveBeenCalledWith("s1", "r1", "RESOURCE_OPENED", 0, "tok");

    await user.click(screen.getByRole("button", { name: /Close viewer/i }));
    await waitFor(() => expect(recordResourceEvent).toHaveBeenCalledWith("s1", "r1", "RESOURCE_CLOSED", expect.any(Number), "tok"));
  });

  it("downloads a resource through an expiring access URL", async () => {
    const user = userEvent.setup();
    render(<ResourcePanel sessionId="s1" token="tok" />);
    await screen.findByText("Exam paper");
    await user.click(screen.getByRole("button", { name: /Download Formula sheet/i }));
    await waitFor(() => expect(getResourceAccess).toHaveBeenCalledWith("s1", "r2", "tok"));
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalled();
  });

  it("reports preview and download failures", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    getResourceAccess.mockRejectedValue(new Error("expired link"));
    const user = userEvent.setup();
    render(<ResourcePanel sessionId="s1" token="tok" />);
    await screen.findByText("Exam paper");
    await user.click(screen.getByRole("button", { name: /Download Formula sheet/i }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/expired link/i)));
    await user.click(screen.getByRole("button", { name: /View Question Paper/i }));
    await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(2));
    alertSpy.mockRestore();
  });

  it("confirms external navigation and records the click", async () => {
    const user = userEvent.setup();
    render(<ResourcePanel sessionId="s1" token="tok" />);
    await screen.findByText("Reference docs");
    await user.click(screen.getByRole("button", { name: /Reference docs/i }));
    const dialog = await screen.findByRole("dialog", { name: /Opening External Resource/i });
    await user.click(within(dialog).getByRole("button", { name: /Cancel/i }));
    expect(recordResourceEvent).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /Reference docs/i }));
    await user.click(await screen.findByRole("button", { name: /Proceed to Resource/i }));
    await waitFor(() =>
      expect(recordResourceEvent).toHaveBeenCalledWith("s1", "r3", "EXTERNAL_RESOURCE_CLICKED", 0, "tok"),
    );
    expect(window.open).toHaveBeenCalledWith("https://example.com/docs", "_blank", "noopener,noreferrer");
  });

  it("ignores unavailable resources outside their window", async () => {
    fetchSessionResources.mockResolvedValue([
      { ...supp, allowed_from: "2999-01-01T00:00:00Z" },
    ]);
    const user = userEvent.setup();
    render(<ResourcePanel sessionId="s1" />);
    await screen.findByText("Formula sheet");
    expect(screen.getByText(/Unlocks at/i)).toBeInTheDocument();
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    const item = document.querySelector(".res-item");
    await user.click(item);
    expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/currently unavailable/i));
    expect(getResourceAccess).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it("refreshes the list on demand", async () => {
    const user = userEvent.setup();
    render(<ResourcePanel sessionId="s1" />);
    await screen.findByText("Exam paper");
    fetchSessionResources.mockResolvedValue([primary]);
    await user.click(screen.getByRole("button", { name: /Refresh resources/i }));
    await waitFor(() => expect(fetchSessionResources).toHaveBeenCalledTimes(2));
    expect((await screen.findAllByText("Exam paper")).length).toBeGreaterThan(0);
  });

  it("does not fetch without a session id", () => {
    render(<ResourcePanel sessionId="" />);
    expect(fetchSessionResources).not.toHaveBeenCalled();
  });
});

describe("answer submission panel", () => {
  it("submits a first typed answer without a replace dialog", async () => {
    const user = userEvent.setup();
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    const editor = await screen.findByPlaceholderText(/Type your essay/i);
    await user.type(editor, "   ");
    expect(screen.getByRole("button", { name: /Submit Typed Answer/i })).toBeDisabled();
    await user.type(editor, "My answer");
    expect(screen.getByText(/First submission/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Submit Typed Answer/i }));
    await waitFor(() =>
      expect(submitTypedAnswer).toHaveBeenCalledWith(
        "s1",
        expect.objectContaining({ typedContent: expect.stringContaining("My answer"), isFinal: true }),
        "tok",
      ),
    );
    expect(await screen.findByText(/submitted successfully/i)).toBeInTheDocument();
    expect(fetchMySubmissions).toHaveBeenCalledTimes(2);
  });

  it("autosaves a draft after a pause", async () => {
    vi.useFakeTimers();
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    fireEvent.change(screen.getByPlaceholderText(/Type your essay/i), {
      target: { value: "draft text" },
    });
    expect(screen.getByText(/Unsaved edits/i)).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await Promise.resolve();
    });
    expect(saveAnswerDraft).toHaveBeenCalled();
    expect(saveAnswerDraft.mock.calls[0][0]).toBe("s1");
    expect(saveAnswerDraft.mock.calls[0][2]).toBe("tok");
  });

  it("submits a file answer with size formatting", async () => {
    const user = userEvent.setup();
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    await user.click(await screen.findByRole("button", { name: /File Upload/i }));
    const file = new File(["%PDF"], "answer.pdf", { type: "application/pdf" });
    await user.upload(document.querySelector('input[type="file"]'), file);
    expect(screen.getByText("answer.pdf")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Submit File/i }));
    await waitFor(() => expect(submitFileAnswer).toHaveBeenCalledWith("s1", expect.any(FormData), "tok"));
  });

  it("rejects oversized files", async () => {
    const user = userEvent.setup();
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    await user.click(await screen.findByRole("button", { name: /File Upload/i }));
    const big = new File(["x"], "big.pdf", { type: "application/pdf" });
    Object.defineProperty(big, "size", { value: 21 * 1024 * 1024 });
    Object.defineProperty(document.querySelector('input[type="file"]'), "files", {
      configurable: true,
      value: [big],
    });
    fireEvent.change(document.querySelector('input[type="file"]'));
    expect(await screen.findByText(/exceeds maximum limit/i)).toBeInTheDocument();
  });

  it("reports submission errors and clears them", async () => {
    submitTypedAnswer.mockRejectedValue(new Error("server unavailable"));
    const user = userEvent.setup();
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    await user.type(await screen.findByPlaceholderText(/Type your essay/i), "answer");
    await user.click(screen.getByRole("button", { name: /Submit Typed Answer/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("server unavailable");
    await user.click(screen.getByRole("button", { name: "✕" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the empty history state", async () => {
    const user = userEvent.setup();
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    await user.click(await screen.findByRole("button", { name: /History/i }));
    expect(await screen.findByText(/No Final Submissions Yet/i)).toBeInTheDocument();
  });

  it("opens a typed submission from the download endpoint", async () => {
    fetchMySubmissions.mockResolvedValue([
      { answer_id: "a1", version: 1, status: "SUBMITTED", artifact_type: "typed_text", submitted_at: "2026-08-20T10:00:00Z" },
    ]);
    const user = userEvent.setup();
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    await user.click(await screen.findByRole("button", { name: /History/i }));
    const createObjectURL = vi.fn(() => "blob:answer");
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = vi.fn();
    await user.click(await screen.findByRole("button", { name: /Download/i }));
    await waitFor(() => expect(getSubmissionDownloadUrl).toHaveBeenCalledWith("s1", "a1", "tok"));
    expect(createObjectURL).toHaveBeenCalled();
  });

  it("locks submissions at three versions and cancels replace", async () => {
    fetchMySubmissions.mockResolvedValue([
      { answer_id: "a1", version: 1, status: "REPLACED" },
      { answer_id: "a2", version: 2, status: "REPLACED" },
      { answer_id: "a3", version: 3, status: "SUBMITTED" },
    ]);
    const user = userEvent.setup();
    const { unmount } = render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    expect(await screen.findByText(/Submissions locked/i)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Type your essay/i)).toBeDisabled();
    unmount();

    fetchMySubmissions.mockResolvedValue([
      { answer_id: "a1", version: 1, status: "SUBMITTED" },
    ]);
    render(<AnswerSubmissionPanel sessionId="s1" token="tok" />);
    await user.type(await screen.findByPlaceholderText(/Type your essay/i), "replace");
    await user.click(screen.getByRole("button", { name: /Submit Typed Answer/i }));
    const dialog = await screen.findByRole("heading", { name: /Replace Submitted Answer/i });
    await user.click(within(dialog.closest(".surface-modal")).getByRole("button", { name: /Cancel/i }));
    expect(submitTypedAnswer).not.toHaveBeenCalled();
  });
});
