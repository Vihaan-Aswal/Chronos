import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const listRecords = vi.fn();
const loadRecord = vi.fn();
const fetchSessionReport = vi.fn();
const rebuildSessionReport = vi.fn();
const recordReportExportAudit = vi.fn();

vi.mock("../api/records.js", () => ({
  listRecords: (...a) => listRecords(...a),
  loadRecord: (...a) => loadRecord(...a),
}));
vi.mock("../api/reports.js", () => ({
  fetchSessionReport: (...a) => fetchSessionReport(...a),
  rebuildSessionReport: (...a) => rebuildSessionReport(...a),
  recordReportExportAudit: (...a) => recordReportExportAudit(...a),
}));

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

import RecordsPage from "../pages/records-page.jsx";
import SessionReport from "../components/session-report.jsx";

const record = {
  session_id: "ses-1",
  teacher_id: "t1",
  start_time: "2026-08-20T10:00:00Z",
  duration_minutes: 42,
  avg_engagement_score: 0.81,
  total_students: 4,
  total_students_simulated: 1,
  tpi: 78,
  metrics_timeline: [
    { time: "0.0m", avgScore: 0.8, students: 4, avgScoreReal: 0.82, avgScoreSimulated: 0.7 },
    { time: "0.5m", avgScore: 0.7, students: 4, avgScoreReal: 0.72, avgScoreSimulated: 0.6 },
  ],
  perStudentTimelines: {
    "usr-real-1": [{ time: "0.0m", score: 0.9 }, { time: "0.5m", score: 0.8 }],
    "12": [{ time: "0.0m", score: 0.4 }],
  },
  studentMeta: {
    "usr-real-1": { isSimulated: false, displayName: "usr-real-1" },
    "12": { isSimulated: true, displayName: "Simulated 12" },
  },
  distribution: null,
  confusionHotspots: [{ time: "3m", percentage: 40, student_count: 2 }],
  atRiskStudents: [{ userId: "usr-real-1", avgScore: 0.3, strikes: 2, identityIssues: 1, reason: "away" }],
};

const localRecord = { ...record, sessionId: "ses-1", startTime: record.start_time, duration: 42, avgScore: 0.81, totalStudents: 4 };

const evidenceReport = {
  session_id: "ses-1",
  generated_at: "2026-08-20T11:00:00Z",
  session_overview: {
    session_id: "ses-1",
    start_time: "2026-08-20T10:00:00Z",
    duration_minutes: 42,
    duration_seconds: 12,
    total_participants: 2,
    policy_id: "CLASSROOM",
    policy_version: "v1",
    is_demo: true,
  },
  observation_coverage: {
    overall_coverage_ratio: 0.92,
    valid_clean_windows: 8,
    valid_warning_windows: 2,
    no_data_windows: 1,
    total_evaluated_windows: 10,
  },
  technical_uncertainty: { no_data_windows: 1, technical_reasons: { CAMERA_UNAVAILABLE: 1 } },
  attention_patterns: {
    valid_warning_windows: 2,
    cue_exposure_seconds: 30,
    longest_warning_streak: 2,
    warning_streaks: { "usr-1": 2 },
  },
  identity_outcomes: { verified_count: 1, mismatch_count: 1, unknown_count: 0 },
  active_presence: { requested: 2, passed: 1, declined: 1, manual_reviews: 0, unavailable: 0 },
  browser_visibility: { page_hidden_events: 2, total_hidden_seconds: 40, blur_events: 1, fullscreen_exits: 1 },
  resource_usage: {
    total_published: 2,
    total_opened: 1,
    external_links_clicked: 1,
    unique_participants: 1,
    resources: [{ title: "Paper", type: "uploaded_pdf", open_count: 2, unique_participants: 1 }],
  },
  answer_submissions: { total_submissions: 2, distinct_participants: 1, late_submissions: 0 },
  student_context: { total_contexts: 1, appeals_by_category: { TECHNICAL: 1 }, resolved_contexts: 0 },
  teacher_actions: { total_actions: 2, by_action: { message: 1, resolve_case: 1 }, affected_participants: 1 },
  recovery_outcomes: { total_warning_windows: 2, recovered_windows: 1, recovery_rate: 0.5 },
  review_prioritization: [
    { participant_id: "usr-1", display_name: "Learner one", priority: "ACTION_REQUIRED", reasons: ["Warning streak"], evidence_links: ["evt-1"] },
  ],
  participant_drilldowns: {
    "usr-1": {
      participant_id: "usr-1",
      display_name: "Learner one",
      duration_minutes: 42,
      avg_score: 0.4,
      warning_windows: 2,
      technical_windows: 1,
      identity_state: "verified",
      active_presence_passed: 1,
      active_presence_total: 2,
      warnings: [{ window_start: "2026-08-20T10:01:00Z", reason_codes: ["ORIENTATION_AWAY"], cue_exposure_seconds: 12 }],
      note: "Needs follow-up",
    },
  },
  is_suppressed_by_policy: false,
};

function renderRecords() {
  return render(
    <MemoryRouter>
      <RecordsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  sessionStorage.clear();
  vi.clearAllMocks();
  listRecords.mockReset();
  loadRecord.mockReset();
  fetchSessionReport.mockReset();
  rebuildSessionReport.mockReset();
  recordReportExportAudit.mockReset().mockResolvedValue(true);
});

describe("records page", () => {
  it("asks students to choose a teacher role", () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1" }));
    sessionStorage.setItem("chronos_role", "student");
    renderRecords();
    expect(screen.getByText(/Records are for teachers/i)).toBeInTheDocument();
    expect(listRecords).not.toHaveBeenCalled();
  });

  it("shows loading, then the record list with formatted facts", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "t1" }));
    sessionStorage.setItem("chronos_role", "teacher");
    listRecords.mockResolvedValue([record]);
    renderRecords();
    expect(screen.getByRole("status")).toHaveTextContent(/Loading records/i);
    expect(await screen.findByText("ses-1")).toBeInTheDocument();
    expect(screen.getByText("4")).toBeInTheDocument();
    expect(screen.getByText("42m")).toBeInTheDocument();
    expect(screen.getByText("81%")).toBeInTheDocument();
    expect(screen.getByText("78")).toBeInTheDocument();
    expect(listRecords).toHaveBeenCalledWith("t1");
  });

  it("shows the empty state and the error state with retry", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "t1" }));
    sessionStorage.setItem("chronos_role", "teacher");
    listRecords.mockResolvedValueOnce([]);
    const { unmount } = renderRecords();
    expect(await screen.findByText(/No records yet/i)).toBeInTheDocument();
    unmount();

    listRecords.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([record]);
    renderRecords();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/records could not load/i);
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(await screen.findByText("ses-1")).toBeInTheDocument();
  });

  it("handles a signed-out user as an error", async () => {
    sessionStorage.setItem("chronos_role", "teacher");
    renderRecords();
    expect(await screen.findByRole("alert")).toHaveTextContent(/records could not load/i);
    expect(listRecords).not.toHaveBeenCalled();
  });

  it("opens a saved record and reports open failures", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "t1" }));
    sessionStorage.setItem("chronos_role", "teacher");
    listRecords.mockResolvedValue([record]);
    loadRecord.mockRejectedValueOnce(new Error("nope")).mockResolvedValueOnce(record);
    const user = userEvent.setup();
    renderRecords();
    await screen.findByText("ses-1");

    await user.click(screen.getByRole("button", { name: /Open record/i }));
    expect(await screen.findByText(/could not be opened/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Open record/i }));
    expect((await screen.findAllByRole("heading", { name: /^Session record$/i })).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: /^Close$/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("opens the evidence report and loads it from the server", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "t1" }));
    sessionStorage.setItem("chronos_role", "teacher");
    listRecords.mockResolvedValue([record]);
    fetchSessionReport.mockResolvedValue(evidenceReport);
    const user = userEvent.setup();
    renderRecords();
    await screen.findByText("ses-1");
    await user.click(screen.getByRole("button", { name: /Evidence report/i }));
    expect(await screen.findByText(/built strictly from append-only events/i)).toBeInTheDocument();
    expect(fetchSessionReport).toHaveBeenCalledWith("ses-1");
  });
});

describe("session report", () => {
  it("renders a saved record with charts, distribution and per-student detail", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <SessionReport sessionData={localRecord} onClose={onClose} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: /^Session record$/i })).toBeInTheDocument();
    expect(screen.getAllByText("ses-1").length).toBeGreaterThan(0);
    expect(screen.getByText(/Attention over time/i)).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: /Show details/i });
    await user.click(toggle);
    expect((await screen.findAllByText(/usr-real-1/)).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: /Hide details/i }));

    await user.click(screen.getByRole("button", { name: /Export PDF/i }));
    expect(doc.save).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /^Close$/i }));
    expect(onClose).toHaveBeenCalled();
  });

  it("saves the record when onSave is provided", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <SessionReport sessionData={localRecord} onClose={vi.fn()} onSave={onSave} />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: /Save record/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith());
    expect(await screen.findByRole("button", { name: /Saved/i })).toBeDisabled();
  });

  it("surfaces a save failure", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("quota"));
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <SessionReport sessionData={localRecord} onClose={vi.fn()} onSave={onSave} />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: /Save record/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/did not save/i);
  });

  it("renders the full evidence report read model", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <SessionReport report={evidenceReport} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    for (const heading of [
      /Review prioritisation/i,
      /Observation coverage/i,
      /Attention patterns/i,
      /Identity continuity/i,
      /Active presence/i,
      /Browser focus transitions/i,
      /Assessment & resources/i,
      /Student context & teacher actions/i,
    ]) {
      expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument();
    }
    expect(screen.getByText("Learner one")).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /Open evidence/i })[0]);
    const dossier = await waitFor(() => {
      const node = document.querySelector(".rec-dossier");
      if (!node) throw new Error("dossier not open");
      return node;
    });
    expect(dossier).toHaveTextContent("Learner one");
    await user.click(within(dossier).getByRole("button", { name: /^Close$/i }));

    await user.click(screen.getByRole("button", { name: /Export PDF/i }));
    expect(recordReportExportAudit).toHaveBeenCalledWith("ses-1", expect.objectContaining({ exportFormat: "pdf" }));
  });

  it("rebuilds an evidence report and handles rebuild failures", async () => {
    const user = userEvent.setup();
    rebuildSessionReport.mockRejectedValueOnce(new Error("rebuild failed")).mockResolvedValueOnce(evidenceReport);
    render(
      <MemoryRouter>
        <SessionReport report={evidenceReport} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: /^Rebuild$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("rebuild failed");
    await user.click(screen.getByRole("button", { name: /Try the event rebuild/i }));
    await waitFor(() => expect(rebuildSessionReport).toHaveBeenCalledTimes(2));
  });

  it("loads an evidence report by id, shows errors and retries", async () => {
    fetchSessionReport.mockRejectedValueOnce(new Error("not ready")).mockResolvedValueOnce(evidenceReport);
    render(
      <MemoryRouter>
        <SessionReport sessionId="ses-1" onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("not ready");
    fireEvent.click(screen.getByRole("button", { name: /Try the event rebuild/i }));
    await waitFor(() => expect(fetchSessionReport).toHaveBeenCalledTimes(1));
  });

  it("handles suppressed NO_ANALYTICS reports", () => {
    const suppressed = {
      ...evidenceReport,
      is_suppressed_by_policy: true,
      session_overview: { ...evidenceReport.session_overview, policy_id: "NO_ANALYTICS" },
    };
    render(
      <MemoryRouter>
        <SessionReport report={suppressed} onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Suppressed")).toBeInTheDocument();
    expect(screen.getByText("NO_ANALYTICS mode")).toBeInTheDocument();
  });

  it("exports the local PDF without a session id", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <SessionReport
          sessionData={{ ...localRecord, sessionId: undefined, tpi: undefined, totalStudents: undefined }}
          onClose={vi.fn()}
        />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole("button", { name: /Export PDF/i }));
    expect(doc.save).toHaveBeenCalled();
  });
});
