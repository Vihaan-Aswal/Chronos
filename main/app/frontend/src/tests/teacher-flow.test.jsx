import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const wsState = vi.hoisted(() => ({ students: {}, cases: [], connected: true }));

vi.mock("../supabase-client", () => ({ supabase: { auth: { signOut: vi.fn() } } }));

vi.mock("../hooks/use-teacher-websocket.js", async () => {
  const React = await import("react");
  function useTeacherWebSocketMock() {
    const [cases, setCases] = React.useState(wsState.cases);
    return { connected: wsState.connected, students: wsState.students, cases, setCases };
  }
  return { default: useTeacherWebSocketMock };
});
vi.mock("../hooks/use-classroom-simulator.js", () => ({
  default: vi.fn(),
  isSimulatedStudentId: (id) => String(id || "").startsWith("usr-sim-"),
}));
vi.mock("../meeting/hms-meeting.jsx", async () => {
  const React = await import("react");
  function HMSMeetingMock({ userName, role, leaveSignal = 0, onLeave }) {
    React.useEffect(() => {
      if (leaveSignal > 0) onLeave?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [leaveSignal]);
    return <div data-testid="hms-meeting">{role}:{userName}</div>;
  }
  return { default: HMSMeetingMock };
});
vi.mock("../components/join-screen.jsx", () => ({
  default: ({ role, onJoin }) => (
    <button type="button" onClick={onJoin}>
      Mock join {role}
    </button>
  ),
}));

const sendTeacherAction = vi.fn();
const sendBatchTeacherAction = vi.fn();
const fetchSessionCases = vi.fn();
const triggerLiveness = vi.fn();
vi.mock("../api/teacher-actions.js", () => ({
  sendTeacherAction: (...a) => sendTeacherAction(...a),
  sendBatchTeacherAction: (...a) => sendBatchTeacherAction(...a),
  fetchSessionCases: (...a) => fetchSessionCases(...a),
}));
vi.mock("../api/liveness.js", () => ({ triggerLiveness: (...a) => triggerLiveness(...a) }));

const doc = {
  internal: { pageSize: { getWidth: () => 210 } },
  setFontSize: vi.fn(),
  setFont: vi.fn(),
  setTextColor: vi.fn(),
  setDrawColor: vi.fn(),
  line: vi.fn(),
  text: vi.fn(),
  splitTextToSize: vi.fn(() => []),
  addPage: vi.fn(),
  save: vi.fn(),
};
vi.mock("jspdf", () => ({
  jsPDF: class FakeJsPDF {
    constructor() {
      return doc;
    }
  },
}));

import TeacherPage from "../pages/teacher-page.jsx";

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderTeacher(path = "/teacher?preview=live") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/teacher" element={<TeacherPage />} />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const flaggedStudent = {
  userId: "u1",
  score: 0.3,
  warningStreak: 3,
  caseState: "ACTION_REQUIRED",
  identityStatus: "verified",
  presence: "present",
};
const stableStudent = {
  userId: "u2",
  score: 0.9,
  warningStreak: 0,
  caseState: "NONE",
  identityStatus: "verified",
  presence: "present",
};
const simulatedStudent = {
  userId: "usr-sim-01",
  score: 0.5,
  warningStreak: 1,
  caseState: "MONITOR",
  identityStatus: "verified",
  presence: "present",
};

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("chronos_user", JSON.stringify({ id: "t1", email: "teacher@x.test" }));
  sessionStorage.setItem("chronos_role", "teacher");
  vi.clearAllMocks();
  wsState.students = { u1: flaggedStudent, u2: stableStudent, "usr-sim-01": simulatedStudent };
  wsState.cases = [];
  wsState.connected = true;
  sendTeacherAction.mockResolvedValue({ status: "ok" });
  sendBatchTeacherAction.mockResolvedValue({ status: "ok" });
  fetchSessionCases.mockResolvedValue({ cases: [] });
  triggerLiveness.mockResolvedValue({ status: "ok" });
  globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  window.history.replaceState({}, "", "/");
});

describe("teacher page", () => {
  it("shows a signed-out screen when no user is present", () => {
    sessionStorage.clear();
    renderTeacher("/teacher");
    expect(screen.getByRole("heading", { name: /session has ended/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Sign in$/i })).toBeInTheDocument();
  });

  it("renders the pre-join desk and opens assessment management", async () => {
    fetchSessionCases.mockResolvedValue({ cases: [{ case_id: "c1", status: "OPEN", category: "ATTENTION_CONCERN", participant_id: "u1", priority: "MONITOR", student_context_count: 1, self_recovery_attempted: false, teacher_action_count: 0 }] });
    const user = userEvent.setup();
    renderTeacher("/teacher");
    expect(screen.getByRole("button", { name: /Mock join teacher/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open records/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Assessment & resources/i }));
    expect(await screen.findByRole("heading", { name: /Assessment Management/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Close assessment management/i }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Assessment Management/i })).not.toBeInTheDocument());
  });

  it("starts the live room with flags, counters and the rail tabs", async () => {
    renderTeacher();
    expect(screen.getByTestId("hms-meeting")).toHaveTextContent("host:teacher@x.test");
    expect(screen.getByRole("heading", { name: /In the room/i })).toHaveTextContent("3 students");
    expect(screen.getByRole("button", { name: /Needs attention \(2\)/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /All students \(3\)/i })).toBeInTheDocument();
    expect(screen.getAllByText(/Action required/i).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Send a message to/i }).length).toBeGreaterThan(0);
  });

  it("switches to all students and shows the clear empty state", async () => {
    wsState.students = { u2: stableStudent };
    const user = userEvent.setup();
    renderTeacher();
    expect(screen.getByText(/All clear/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /All students \(1\)/i }));
    expect(screen.getByRole("button", { name: /Ignore the concern for u2/i })).toBeInTheDocument();
  });

  it("shows an empty room state", () => {
    wsState.students = {};
    renderTeacher();
    expect(screen.getByText(/No students yet/i)).toBeInTheDocument();
  });

  it("toggles class context, strict mode and the simulator", async () => {
    const user = userEvent.setup();
    renderTeacher();
    expect(screen.getByText("Class context")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Class$/i }));
    await waitFor(() => expect(screen.getByText("Exam context")).toBeInTheDocument());
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/session/set-class-context"),
      expect.objectContaining({ method: "POST" }),
    );

    await user.click(screen.getByRole("button", { name: /^Normal tab$/i }));
    await waitFor(() => expect(screen.getByText("Strict tab policy")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /^Simulate$/i }));
    expect(screen.getByText("Simulator on")).toBeInTheDocument();
  });

  it("reverts the mode when the toggle request fails", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false });
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("button", { name: /^Class$/i }));
    await waitFor(() => expect(screen.getByText("Class context")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: /^Normal tab$/i }));
    await waitFor(() => expect(screen.getByText("Normal tab policy")).toBeInTheDocument());
  });

  it("runs a liveness check for the room", async () => {
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("button", { name: /Check engagement/i }));
    await waitFor(() => expect(triggerLiveness).toHaveBeenCalledWith("default-session", null));
  });

  it("sends a private message through the modal", async () => {
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("button", { name: /Send a message to u1/i }));
    const dialog = await screen.findByRole("dialog", { name: /Send a private message/i });
    const textarea = within(dialog).getByLabelText("Message");
    expect(within(dialog).getByRole("button", { name: /Send message/i })).toBeDisabled();
    await user.type(textarea, "Please refocus");
    await user.click(within(dialog).getByRole("button", { name: /Send message/i }));
    await waitFor(() => expect(sendTeacherAction).toHaveBeenCalledWith("default-session", "u1", "message", "Please refocus"));
    expect(await screen.findByText("Message sent.")).toBeInTheDocument();
  });

  it("surfaces message send failures", async () => {
    sendTeacherAction.mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("button", { name: /Send a message to u1/i }));
    const dialog = await screen.findByRole("dialog", { name: /Send a private message/i });
    await user.type(within(dialog).getByLabelText("Message"), "hello");
    await user.click(within(dialog).getByRole("button", { name: /Send message/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/message did not send/i);
  });

  it("marks a student engaged and falls back gracefully on failure", async () => {
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("button", { name: /Mark u1 engaged/i }));
    await waitFor(() => expect(sendTeacherAction).toHaveBeenCalledWith("default-session", "u1", "mark_engaged"));
    sendTeacherAction.mockRejectedValueOnce(new Error("offline"));
    await user.click(screen.getByRole("button", { name: /Mark u1 engaged/i }));
    expect(await screen.findByText(/Could not mark engaged/i)).toBeInTheDocument();
  });

  it("ignores and removes students", async () => {
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("button", { name: /Ignore the concern for u1/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Needs attention \(1\)/i })).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /All students \(3\)/i }));
    await user.click(screen.getByRole("button", { name: /Remove u1 from the room/i }));
    const dialog = await screen.findByRole("dialog", { name: /Remove from the room/i });
    await user.click(within(dialog).getByRole("button", { name: /^Remove$/i }));
    await waitFor(() => expect(sendTeacherAction).toHaveBeenCalledWith("default-session", "u1", "remove"));
    expect(screen.getByRole("heading", { name: /In the room/i })).toHaveTextContent("2 students");
  });

  it("opens the triage queue and executes batch actions", async () => {
    wsState.cases = [
      {
        case_id: "case-1",
        participant_id: "u1",
        status: "ACTION_REQUIRED",
        category: "ATTENTION_CONCERN",
        priority: "ACTION_REQUIRED",
        display_name: "Learner One",
        student_context_count: 1,
        self_recovery_attempted: false,
        teacher_action_count: 0,
        reason_codes: ["ORIENTATION_AWAY"],
      },
    ];
    fetchSessionCases.mockResolvedValue({ cases: wsState.cases });
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("tab", { name: /Triage queue/i }));
    expect(await screen.findByText("u1")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /Select case u1/i }));
    const resolve = screen.getAllByRole("button", { name: /^Resolve$/i }).at(-1);
    await user.click(resolve);
    await waitFor(() =>
      expect(sendBatchTeacherAction).toHaveBeenCalledWith(
        "default-session",
        expect.objectContaining({ actionType: expect.stringMatching(/resolve/) }),
      ),
    );
  });

  it("ends the session, shows the record and saves it", async () => {
    const user = userEvent.setup();
    renderTeacher();
    await user.click(screen.getByRole("button", { name: /End session/i }));
    const dialog = await screen.findByRole("dialog", { name: /End the session/i });
    await user.click(within(dialog).getByRole("button", { name: /^End session$/i }));
    expect(await screen.findByRole("heading", { name: /^Session record$/i })).toBeInTheDocument();
    expect(screen.getByText(/Attention over time/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Save record/i }));
    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/session/save-analytics"),
        expect.objectContaining({ method: "POST" }),
      ),
    );
    await user.click(screen.getByRole("button", { name: /^Close$/i }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/"));
  });

  it("auto-joins after readiness and closes the rail with Escape", async () => {
    render(
      <MemoryRouter
        initialEntries={[{ pathname: "/teacher", state: { readinessCompleted: true, user: { id: "t1", email: "t@x" } } }]}
      >
        <Routes>
          <Route path="/teacher" element={<TeacherPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId("hms-meeting")).toBeInTheDocument());
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: /^Students$/i })).toBeInTheDocument());
  });
});
