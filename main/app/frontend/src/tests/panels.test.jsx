import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getMyConsents = vi.fn();
const withdrawConsent = vi.fn();
const recordConsent = vi.fn();
const exportMyData = vi.fn();
const requestErasure = vi.fn();
const submitStudentContext = vi.fn();
vi.mock("../api/privacy.js", () => ({
  getMyConsents: (...a) => getMyConsents(...a),
  withdrawConsent: (...a) => withdrawConsent(...a),
  recordConsent: (...a) => recordConsent(...a),
  exportMyData: (...a) => exportMyData(...a),
  requestErasure: (...a) => requestErasure(...a),
  submitStudentContext: (...a) => submitStudentContext(...a),
}));

import StudentHealthPanel from "../components/student/student-health-panel.jsx";
import PrivacySettingsDrawer from "../components/privacy/privacy-settings-drawer.jsx";
import DashboardTopbar from "../components/teacher/dashboard-topbar.jsx";
import StudentCard from "../components/teacher/student-card.jsx";
import { ActionIconButton, MediaControlButton } from "../components/teacher/teacher-buttons.jsx";

beforeEach(() => {
  vi.clearAllMocks();
  getMyConsents.mockResolvedValue({
    consents: [
      { scope: "ATTENTION_TELEMETRY", grant_or_decline: "GRANT" },
      { scope: "BROWSER_CONTEXT_TELEMETRY", grant_or_decline: "DECLINE" },
      { scope: "CAMERA_LOCAL_PROCESSING", grant_or_decline: "GRANT", withdrawn_at: "2026-08-20T10:00:00Z" },
    ],
  });
  withdrawConsent.mockResolvedValue({ status: "success" });
  recordConsent.mockResolvedValue({ status: "success" });
  exportMyData.mockResolvedValue({ records: [] });
  requestErasure.mockResolvedValue({ status: "REQUESTED" });
  submitStudentContext.mockResolvedValue({ status: "success" });
  URL.createObjectURL = vi.fn(() => "blob:mock");
  URL.revokeObjectURL = vi.fn();
  HTMLAnchorElement.prototype.click = vi.fn();
});

describe("student health panel", () => {
  it("reports healthy camera, network and identity", () => {
    render(<StudentHealthPanel />);
    expect(screen.getByRole("heading", { name: /System Health/i })).toBeInTheDocument();
    expect(screen.getByText("HEALTHY")).toBeInTheDocument();
    expect(screen.getByText("CONNECTED")).toBeInTheDocument();
    expect(screen.getByText("VERIFIED")).toBeInTheDocument();
    expect(screen.getByText("NOT_REQUESTED")).toBeInTheDocument();
    expect(screen.getByText(/Camera feed and framing are clear/i)).toBeInTheDocument();
  });

  it("reports offline camera, low light, degraded network and presence states", () => {
    render(
      <StudentHealthPanel
        cameraActive={false}
        faceDetected={false}
        lightingQuality="low"
        networkStatus="reconnecting"
        identityState="MISMATCH"
        activePresenceState="IN_PROGRESS"
      />,
    );
    expect(screen.getByText("OFFLINE")).toBeInTheDocument();
    expect(screen.getByText(/Camera feed unavailable/i)).toBeInTheDocument();
    expect(screen.getByText("RECONNECTING")).toBeInTheDocument();
    expect(screen.getByText(/Connection degraded/i)).toBeInTheDocument();
    expect(screen.getByText("MISMATCH")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry Camera/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Re-Verify Identity/i })).toBeInTheDocument();
    expect(screen.getByText("IN_PROGRESS")).toBeInTheDocument();
  });

  it("shows the no-face and low-light copy", () => {
    const { rerender } = render(<StudentHealthPanel faceDetected={false} />);
    expect(screen.getByText("NO FACE")).toBeInTheDocument();
    expect(screen.getByText(/Align your face/i)).toBeInTheDocument();
    rerender(<StudentHealthPanel lightingQuality="low" />);
    expect(screen.getByText(/Lighting is low/i)).toBeInTheDocument();
  });

  it("retries camera and identity with callbacks or the media API", async () => {
    const user = userEvent.setup();
    const onRetryCamera = vi.fn().mockResolvedValue(undefined);
    const onRetryIdentity = vi.fn().mockResolvedValue(undefined);
    const onOpenContextModal = vi.fn();
    render(
      <StudentHealthPanel
        cameraActive={false}
        identityState="CHECKING"
        onRetryCamera={onRetryCamera}
        onRetryIdentity={onRetryIdentity}
        onOpenContextModal={onOpenContextModal}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Retry Camera/i }));
    expect(onRetryCamera).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Re-Verify Identity/i }));
    expect(onRetryIdentity).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Add Context/i }));
    expect(onOpenContextModal).toHaveBeenCalled();
  });

  it("falls back to getUserMedia and swallows failures", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    render(<StudentHealthPanel cameraActive={false} identityState="CHECKING" />);
    await user.click(screen.getByRole("button", { name: /Retry Camera/i }));
    expect(await screen.findByRole("button", { name: /Retrying Permission/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Re-Verify Identity/i }));
    expect(await screen.findByRole("button", { name: /Verifying/i })).toBeInTheDocument();
  });
});

describe("privacy settings drawer", () => {
  function renderDrawer(props = {}) {
    return render(<PrivacySettingsDrawer isOpen onClose={vi.fn()} token="tok" sessionId="ses-1" {...props} />);
  }

  it("renders nothing when closed", () => {
    render(<PrivacySettingsDrawer isOpen={false} onClose={vi.fn()} token="tok" />);
    expect(screen.queryByText(/Privacy & Data Controls/i)).not.toBeInTheDocument();
  });

  it("loads consent states and withdraws or grants optional scopes", async () => {
    const user = userEvent.setup();
    renderDrawer();
    expect(await screen.findByText(/Attention & Gaze Metrics/i)).toBeInTheDocument();
    expect(getMyConsents).toHaveBeenCalledWith("tok", "ses-1");

    const buttons = screen.getAllByRole("button", { name: /Granted \(Withdraw\)/i });
    await user.click(buttons[0]);
    await waitFor(() => expect(withdrawConsent).toHaveBeenCalledWith("tok", expect.objectContaining({ sessionId: "ses-1" })));
    expect(await screen.findByRole("status")).toHaveTextContent(/Withdrew consent/i);

    const grant = screen.getAllByRole("button", { name: /Declined \(Grant\)/i })[0];
    await user.click(grant);
    await waitFor(() => expect(recordConsent).toHaveBeenCalledWith("tok", expect.objectContaining({ grant: true })));
  });

  it("reports consent action failures", async () => {
    withdrawConsent.mockRejectedValue(new Error("cannot withdraw"));
    const user = userEvent.setup();
    renderDrawer();
    await screen.findByText(/Attention & Gaze Metrics/i);
    await user.click(screen.getAllByRole("button", { name: /Granted \(Withdraw\)/i })[0]);
    expect(await screen.findByRole("alert")).toHaveTextContent("cannot withdraw");
  });

  it("submits a context note and validates empty text", async () => {
    const user = userEvent.setup();
    renderDrawer();
    await user.click(screen.getByRole("button", { name: /^Add Context$/i }));
    const submit = screen.getByRole("button", { name: /Submit Context Note/i });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Explanation/i), { target: { value: "Router restarted" } });
    await user.selectOptions(screen.getByLabelText(/Issue Category/i), "NETWORK_CONNECTIVITY");
    await user.click(screen.getByRole("checkbox", { name: /Request teacher assistance/i }));
    await user.click(submit);
    await waitFor(() =>
      expect(submitStudentContext).toHaveBeenCalledWith(
        "tok",
        "ses-1",
        expect.objectContaining({ explanationText: "Router restarted", requestedHelp: true }),
      ),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(/context submitted/i);
  });

  it("reports context submission failures", async () => {
    submitStudentContext.mockRejectedValue(new Error("context failed"));
    const user = userEvent.setup();
    renderDrawer();
    await user.click(screen.getByRole("button", { name: /^Add Context$/i }));
    fireEvent.change(screen.getByLabelText(/Explanation/i), { target: { value: "x" } });
    await user.click(screen.getByRole("button", { name: /Submit Context Note/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("context failed");
  });

  it("exports a JSON archive and requests erasure", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderDrawer();
    await screen.findByText(/Attention & Gaze Metrics/i);
    await user.click(screen.getByRole("button", { name: /My Data & DSR/i }));
    await user.click(screen.getByRole("button", { name: /Download Personal JSON Archive/i }));
    await waitFor(() => expect(exportMyData).toHaveBeenCalledWith("tok"));
    expect(URL.createObjectURL).toHaveBeenCalled();
    expect(await screen.findByRole("status")).toHaveTextContent(/Export complete/i);

    await user.click(screen.getByRole("button", { name: /Request Data Deletion/i }));
    await waitFor(() => expect(requestErasure).toHaveBeenCalledWith("tok", expect.objectContaining({ sessionId: "ses-1" })));
    expect(await screen.findByRole("status")).toHaveTextContent(/Deletion request status/i);
    confirmSpy.mockRestore();
  });

  it("handles export and deletion failures", async () => {
    exportMyData.mockRejectedValue(new Error("export down"));
    requestErasure.mockRejectedValue(new Error("delete down"));
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderDrawer();
    await screen.findByText(/Attention & Gaze Metrics/i);
    await user.click(screen.getByRole("button", { name: /My Data & DSR/i }));
    await user.click(screen.getByRole("button", { name: /Download Personal JSON Archive/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("export down");
    await user.click(screen.getByRole("button", { name: /Request Data Deletion/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("delete down");
    confirmSpy.mockRestore();
  });

  it("skips deletion when the user cancels", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderDrawer();
    await screen.findByText(/Attention & Gaze Metrics/i);
    await user.click(screen.getByRole("button", { name: /My Data & DSR/i }));
    await user.click(screen.getByRole("button", { name: /Request Data Deletion/i }));
    expect(requestErasure).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});

describe("teacher dashboard chrome", () => {
  it("renders session identity, policy and connection state", () => {
    render(
      <DashboardTopbar
        sessionId="ses-1"
        user={{ email: "teacher@x.test" }}
        connected
        policyId="SUPERVISED_ASSESSMENT"
        simulateClassroom={false}
        onToggleSimulate={vi.fn()}
        livenessLoading={false}
        onCheckEngagement={vi.fn()}
        onOpenAssessmentModal={vi.fn()}
      />,
    );
    expect(screen.getByText(/teacher@x\.test/)).toBeInTheDocument();
    expect(screen.getByText(/SUPERVISED_ASSESSMENT/)).toBeInTheDocument();
    expect(screen.getByText("Live")).toBeInTheDocument();
    expect(screen.getByText("Simulate")).toBeInTheDocument();
  });

  it("toggles the simulator and engagement check", async () => {
    const onToggleSimulate = vi.fn();
    const onCheckEngagement = vi.fn();
    const onOpenAssessmentModal = vi.fn();
    const user = userEvent.setup();
    render(
      <DashboardTopbar
        sessionId="ses-1"
        connected={false}
        simulateClassroom
        onToggleSimulate={onToggleSimulate}
        livenessLoading
        onCheckEngagement={onCheckEngagement}
        onOpenAssessmentModal={onOpenAssessmentModal}
      />,
    );
    expect(screen.getByText("Offline")).toBeInTheDocument();
    expect(screen.getByText("Simulate on")).toBeInTheDocument();
    expect(screen.getByText("Sending...")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Simulate on/i }));
    expect(onToggleSimulate).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Assessment/i }));
    expect(onOpenAssessmentModal).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
  });
});

describe("teacher row helpers", () => {
  it("renders both action button variants", async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <div>
        <ActionIconButton title="Mark" onClick={onClick}>
          X
        </ActionIconButton>
        <MediaControlButton title="Mic" state="off" danger onClick={onClick}>
          M
        </MediaControlButton>
      </div>,
    );
    await user.click(screen.getByRole("button", { name: "Mark" }));
    await user.click(screen.getByRole("button", { name: "Mic" }));
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Mic" })).toHaveClass("is-off", "is-danger");
  });

  it("renders the student card with attention and identity facts", () => {
    render(
      <MemoryRouter>
        <StudentCard
          student={{
            userId: "u1",
            score: 0.32,
            timestamp: "2026-08-20T10:00:00Z",
            gazeDirection: "away",
            presence: "present",
            identityStatus: "mismatch",
            warningStreak: 2,
            strikes: 1,
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByText(/u1/)).toBeInTheDocument();
  });
});
