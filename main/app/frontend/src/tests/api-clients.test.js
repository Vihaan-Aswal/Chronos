import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import * as answers from "../api/answers.js";
import * as identity from "../api/identity.js";
import * as http from "../api/http.js";
import * as liveness from "../api/liveness.js";
import * as nudge from "../api/nudge.js";
import * as presence from "../api/presence.js";
import * as privacy from "../api/privacy.js";
import * as records from "../api/records.js";
import * as reports from "../api/reports.js";
import * as resources from "../api/resources.js";
import * as teacherActions from "../api/teacher-actions.js";
import * as wsAuth from "../api/ws-auth.js";

const BASE = "http://localhost:8000";

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: vi.fn().mockResolvedValue(body),
    text: vi.fn().mockResolvedValue(typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function lastCall() {
  return globalThis.fetch.mock.calls[globalThis.fetch.mock.calls.length - 1];
}

function lastInit() {
  return lastCall()[1];
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("http helper", () => {
  it("builds auth headers from the session token and user fallback", () => {
    expect(http.authHeaders({ "X-Test": "1" })).toEqual({ "X-Test": "1" });
    sessionStorage.setItem("chronos_user", JSON.stringify({ token: "user-token" }));
    expect(http.authHeaders()).toEqual({ Authorization: "Bearer user-token" });
    sessionStorage.setItem("chronos_token", "direct-token");
    expect(http.authHeaders({ "X-Test": "1" })).toEqual({
      Authorization: "Bearer direct-token",
      "X-Test": "1",
    });
  });

  it("prefixes the backend base and keeps request options", async () => {
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch.mockResolvedValue(jsonResponse({ ok: true }));
    const signal = new AbortController().signal;
    await http.apiFetch("/session/s1/end", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal,
    });
    expect(lastCall()[0]).toBe(`${BASE}/session/s1/end`);
    expect(lastInit()).toMatchObject({
      method: "POST",
      body: "{}",
      signal,
      headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
    });

    await http.apiFetch("https://hms.example/token", { method: "POST" });
    expect(lastCall()[0]).toBe("https://hms.example/token");
  });
});

describe("ws-auth", () => {
  it("reads tokens from session storage in priority order", () => {
    expect(wsAuth.getAuthToken()).toBe("");
    sessionStorage.setItem("chronos_user", JSON.stringify({ token: "user-token" }));
    sessionStorage.setItem("chronos_user", "{bad json");
    expect(wsAuth.getAuthToken()).toBe("");
    sessionStorage.setItem("chronos_token", "direct-token");
    expect(wsAuth.getAuthToken()).toBe("direct-token");
  });

  it("requests a single-use ticket with bearer auth", async () => {
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch.mockResolvedValue(jsonResponse({ ticket: "wst_1" }));
    await expect(wsAuth.getWebSocketTicket("ses-1", "teacher")).resolves.toBe("wst_1");
    expect(lastCall()[0]).toBe(`${BASE}/ws/ticket`);
    expect(lastInit().headers.Authorization).toBe("Bearer tok");
    expect(JSON.parse(lastInit().body)).toEqual({ session_id: "ses-1", channel: "teacher" });
  });

  it("surfaces ticket failures with status text", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse("nope", { ok: false, status: 403 }));
    await expect(wsAuth.getWebSocketTicket("ses-1")).rejects.toThrow(/403/);
  });
});

describe("answers client", () => {
  it("saves drafts and submits typed answers", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ answer_id: "a1" }));
    await answers.saveAnswerDraft("s1", "draft text", "tok");
    expect(lastCall()[0]).toBe(`${BASE}/api/v1/sessions/s1/answers/draft`);
    expect(lastInit().headers.Authorization).toBe("Bearer tok");
    expect(JSON.parse(lastInit().body)).toEqual({ typed_content: "draft text" });

    await answers.submitTypedAnswer("s1", { typedContent: "final", clientSubmissionId: "c1" }, "tok");
    expect(JSON.parse(lastInit().body)).toEqual({
      typed_content: "final",
      is_final: true,
      client_submission_id: "c1",
    });

    await answers.submitTypedAnswer("s1", { typedContent: "final" }, "tok");
    expect(JSON.parse(lastInit().body).client_submission_id).toMatch(/^sub-/);
  });

  it("submits file answers without a JSON content type", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ answer_id: "a1" }));
    const form = new FormData();
    await answers.submitFileAnswer("s1", form);
    expect(lastInit().headers["Content-Type"]).toBeUndefined();
    expect(lastInit().body).toBe(form);
  });

  it("fetches submissions in all response shapes", async () => {
    globalThis.fetch.mockResolvedValueOnce(jsonResponse([{ id: 1 }]));
    await expect(answers.fetchMySubmissions("s1")).resolves.toEqual([{ id: 1 }]);
    globalThis.fetch.mockResolvedValueOnce(jsonResponse({ submissions: [{ id: 2 }] }));
    await expect(answers.fetchMySubmissions("s1")).resolves.toEqual([{ id: 2 }]);
    globalThis.fetch.mockResolvedValueOnce(jsonResponse({ items: [{ id: 3 }] }));
    await expect(answers.fetchTeacherSubmissions("s1")).resolves.toEqual([{ id: 3 }]);
    globalThis.fetch.mockResolvedValueOnce(jsonResponse({}));
    await expect(answers.fetchTeacherSubmissions("s1")).resolves.toEqual([]);
  });

  it("gets a signed submission download url", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ download_url: "https://x" }));
    await expect(answers.getSubmissionDownloadUrl("s1", "a1")).resolves.toEqual({ download_url: "https://x" });
  });

  it("uses server error details when requests fail", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ detail: "boom" }, { ok: false, status: 400 }));
    await expect(answers.saveAnswerDraft("s1", "x")).rejects.toThrow("boom");
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockRejectedValue(new Error("no json")),
    });
    await expect(answers.fetchMySubmissions("s1")).rejects.toThrow(/Failed to fetch submissions: 500/);
  });
});

describe("identity client", () => {
  it("registers and fetches embeddings", async () => {
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await expect(identity.registerIdentity("u1", [1, 2])).resolves.toEqual({ status: "success" });
    expect(lastCall()[0]).toBe(`${BASE}/identity/register`);
    expect(JSON.parse(lastInit().body)).toEqual({ user_id: "u1", embedding: [1, 2] });

    await identity.fetchIdentity("u/1");
    expect(lastCall()[0]).toBe(`${BASE}/identity/u%2F1`);
  });

  it("swallows transport errors into result objects", async () => {
    globalThis.fetch.mockRejectedValue(new Error("offline"));
    await expect(identity.registerIdentity("u1", [1])).resolves.toEqual({ status: "error", message: "offline" });
    await expect(identity.fetchIdentity("u1")).resolves.toEqual({ exists: false, error: "offline" });
  });
});

describe("simpler action clients", () => {
  it("triggers liveness", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await liveness.triggerLiveness("s1", "u1");
    expect(lastCall()[0]).toBe(`${BASE}/liveness/trigger`);
    expect(JSON.parse(lastInit().body)).toEqual({ session_id: "s1", user_id: "u1" });
    await liveness.triggerLiveness("s1");
    expect(JSON.parse(lastInit().body)).toEqual({ session_id: "s1" });
    globalThis.fetch.mockResolvedValue({ ok: false, statusText: "Bad" });
    await expect(liveness.triggerLiveness("s1")).rejects.toThrow(/Bad/);
  });

  it("sends nudges", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await nudge.sendNudge("s1", "u1", "soft");
    expect(JSON.parse(lastInit().body)).toEqual({ session_id: "s1", user_id: "u1", nudge_type: "soft" });
    globalThis.fetch.mockResolvedValue({ ok: false, statusText: "Bad" });
    await expect(nudge.sendNudge("s1", "u1", "soft")).rejects.toThrow(/Failed to send nudge/);
  });

  it("drives the presence challenge endpoints", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await presence.requestPresenceChallenge("s1", { trigger: "join" });
    expect(lastCall()[0]).toBe(`${BASE}/api/v1/sessions/s1/presence/challenge/request`);
    await presence.respondPresenceChallenge("s1", { challenge_id: "c1" });
    await presence.declinePresenceChallenge("s1", { challenge_id: "c1" });
    await presence.requestManualReview("s1", { challenge_id: "c1" });
    expect(lastCall()[0]).toBe(`${BASE}/api/v1/sessions/s1/presence/challenge/manual-request`);
    globalThis.fetch.mockResolvedValue(jsonResponse({ detail: "blocked" }, { ok: false, status: 429 }));
    await expect(presence.requestPresenceChallenge("s1")).rejects.toThrow("blocked");
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockRejectedValue(new Error("nope")),
    });
    await expect(presence.requestPresenceChallenge("s1")).rejects.toThrow(/500/);
  });

  it("covers every presence failure message", async () => {
    const cases = [
      [presence.respondPresenceChallenge, "Failed to submit presence challenge"],
      [presence.declinePresenceChallenge, "Failed to decline presence challenge"],
      [presence.requestManualReview, "Failed to request manual review"],
    ];
    for (const [fn, message] of cases) {
      globalThis.fetch.mockResolvedValue({
        ok: false,
        status: 500,
        json: vi.fn().mockRejectedValue(new Error("nope")),
      });
      await expect(fn("s1", {})).rejects.toThrow(message);
    }
  });
});

describe("privacy client", () => {
  it("records single and batch consent", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await privacy.recordConsent("tok", { scope: "ATTENTION_TELEMETRY", grant: true, sessionId: "s1" });
    expect(JSON.parse(lastInit().body)).toMatchObject({ scope: "ATTENTION_TELEMETRY", grant: true, session_id: "s1" });
    await privacy.recordConsent("tok", { scopes: { A: true }, sessionId: "s1" });
    expect(JSON.parse(lastInit().body).scopes).toEqual({ A: true });
    expect(lastInit().headers.Authorization).toBe("Bearer tok");
  });

  it("withdraws and reads consent", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await privacy.withdrawConsent("tok", { scope: "A", sessionId: "s1" });
    await privacy.getMyConsents("tok", "s1");
    expect(lastCall()[0]).toContain("/privacy/consent/mine?session_id=s1");
    await privacy.getMyConsents("tok");
    expect(lastCall()[0]).toContain("/privacy/consent/mine");
  });

  it("exports, erases and submits context", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await privacy.exportMyData("tok");
    await privacy.requestErasure("tok", { sessionId: "s1", dataClasses: ["TELEMETRY"], reason: "r" });
    expect(JSON.parse(lastInit().body)).toEqual({ session_id: "s1", data_classes: ["TELEMETRY"], reason: "r" });
    await privacy.requestErasure("tok");
    await privacy.submitStudentContext("tok", "s1", {
      appealCategory: "TECHNICAL",
      explanationText: "wifi",
      requestedHelp: true,
      attachedToEventIds: ["e1"],
    });
    expect(JSON.parse(lastInit().body)).toEqual({
      appeal_category: "TECHNICAL",
      explanation_text: "wifi",
      requested_help: true,
      attached_to_event_ids: ["e1"],
    });
  });

  it("maps error envelopes", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ detail: "bad consent" }, { ok: false, status: 400 }));
    await expect(privacy.recordConsent("tok", { scope: "A" })).rejects.toThrow("bad consent");
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockRejectedValue(new Error("x")),
    });
    await expect(privacy.recordConsent("tok", { scope: "A" })).rejects.toThrow("Failed to record consent");
    await expect(privacy.withdrawConsent("tok", { scope: "A" })).rejects.toThrow("Failed to withdraw consent");
    await expect(privacy.getMyConsents("tok")).rejects.toThrow("Failed to fetch consent records");
    await expect(privacy.exportMyData("tok")).rejects.toThrow("Failed to export personal data");
    await expect(privacy.requestErasure("tok")).rejects.toThrow("Failed to submit deletion request");
    await expect(privacy.submitStudentContext("tok", "s1", {})).rejects.toThrow("Failed to submit student context");
  });
});

describe("records client", () => {
  const analytics = {
    session_id: "s1",
    teacher_id: "t1",
    start_time: "2026-08-20T10:00:00Z",
    duration_minutes: 5,
    avg_engagement_score: 80,
    total_students: 3,
    tpi: 0.7,
    metrics_timeline: [
      {
        avgScore: 0.8,
        studentCount: 2,
        students: {
          "usr-real-000001": { score: 0.8, isSimulated: false },
          "12": { score: 0.4, isSimulated: true },
        },
      },
    ],
    confusion_hotspots: [{ time: "1m" }],
    at_risk_students: [{ user_id: "u1", avg_score: 30, strikes: 2, identity_issues: 1, reason: "away" }],
  };

  it("lists teacher records", async () => {
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch.mockResolvedValue(jsonResponse({ sessions: [{ id: 1 }] }));
    await expect(records.listRecords("t 1")).resolves.toEqual([{ id: 1 }]);
    expect(lastCall()[0]).toBe(`${BASE}/session/analytics/list?teacher_id=t%201`);
    expect(lastInit().headers.Authorization).toBe("Bearer tok");
    globalThis.fetch.mockResolvedValue(jsonResponse({}));
    await expect(records.listRecords("t1")).resolves.toEqual([]);
    globalThis.fetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(records.listRecords("t1")).rejects.toThrow(/Failed to load records/);
  });

  it("loads a record with the bearer token", async () => {
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch.mockResolvedValue(jsonResponse({ exists: true, analytics: [analytics] }));
    await records.loadRecord("s1");
    expect(lastInit().headers.Authorization).toBe("Bearer tok");
  });

  it("normalises a stored analytics record", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ exists: true, analytics: [analytics] }));
    const record = await records.loadRecord("s1");
    expect(record.sessionId).toBe("s1");
    expect(record.totalStudentsSimulated).toBe(1);
    expect(record.totalStudentsReal).toBe(2);
    expect(record.metricsTimeline[0]).toMatchObject({
      time: "0.0m",
      avgScore: 0.8,
      students: 2,
      avgScoreReal: 0.8,
      avgScoreSimulated: 0.4,
    });
    expect(record.perStudentTimelines["usr-real-000001"]).toEqual([{ time: "0.0m", score: 0.8 }]);
    expect(record.studentMeta["12"].displayName).toContain("Simulated");
    expect(record.atRiskStudents[0]).toEqual({
      userId: "u1",
      avgScore: 30,
      strikes: 2,
      identityIssues: 1,
      reason: "away",
    });
  });

  it("handles sparse records and missing analytics", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ exists: true, analytics: [{ session_id: "s1" }] }));
    const record = await records.loadRecord("s1");
    expect(record.metricsTimeline).toEqual([]);
    expect(record.duration).toBe(0);

    globalThis.fetch.mockResolvedValue(jsonResponse({ exists: false }));
    await expect(records.loadRecord("s1")).rejects.toThrow("No record found for this session.");
    globalThis.fetch.mockResolvedValue({ ok: false, status: 404 });
    await expect(records.loadRecord("s1")).rejects.toThrow(/Failed to load record/);
  });
});

describe("reports client", () => {
  it("fetches, rebuilds and audits reports", async () => {
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch.mockResolvedValue(jsonResponse({ report: { id: "r1" } }));
    await expect(reports.fetchSessionReport("s/1")).resolves.toEqual({ id: "r1" });
    expect(lastCall()[0]).toBe(`${BASE}/api/v1/sessions/s%2F1/report`);
    await reports.fetchSessionReport("s1", { forceRebuild: true, token: "explicit" });
    expect(lastCall()[0]).toBe(`${BASE}/api/v1/sessions/s1/report?force_rebuild=true`);
    expect(lastInit().headers.Authorization).toBe("Bearer explicit");
    await reports.rebuildSessionReport("s1", "tok");
    expect(lastInit().method).toBe("POST");
    await expect(reports.recordReportExportAudit("s1", { exportFormat: "csv", token: "tok" })).resolves.toBe(true);
    expect(lastCall()[0]).toContain("export_format=csv");
  });

  it("maps report errors", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ detail: "forbidden" }, { ok: false, status: 403 }));
    await expect(reports.fetchSessionReport("s1")).rejects.toThrow("forbidden");
    await expect(reports.rebuildSessionReport("s1")).rejects.toThrow("forbidden");
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: vi.fn().mockRejectedValue(new Error("x")),
    });
    await expect(reports.fetchSessionReport("s1")).rejects.toThrow(/HTTP 500/);
    await expect(reports.rebuildSessionReport("s1")).rejects.toThrow(/HTTP 500/);
    await expect(reports.recordReportExportAudit("s1")).resolves.toBe(false);
  });

  it("falls back to an empty token when storage throws", async () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    globalThis.fetch.mockResolvedValue(jsonResponse({ report: {} }));
    await reports.fetchSessionReport("s1");
    expect(lastInit().headers.Authorization).toBeUndefined();
    spy.mockRestore();
  });
});

describe("resources client", () => {
  it("lists, uploads, links, deletes, accesses and records events", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ resources: [{ id: 1 }] }));
    await expect(resources.fetchSessionResources("s1", "tok")).resolves.toEqual([{ id: 1 }]);
    globalThis.fetch.mockResolvedValue(jsonResponse([{ id: 2 }]));
    await expect(resources.fetchSessionResources("s1")).resolves.toEqual([{ id: 2 }]);

    globalThis.fetch.mockResolvedValue(jsonResponse({ resource_id: "r1" }));
    const form = new FormData();
    await resources.uploadSessionResource("s1", form);
    expect(lastInit().headers["Content-Type"]).toBeUndefined();
    await resources.addExternalLink("s1", { title: "Docs", declared_url: "https://x" });
    expect(JSON.parse(lastInit().body)).toEqual({ title: "Docs", declared_url: "https://x" });
    await resources.deleteSessionResource("s1", "r1");
    expect(lastInit().method).toBe("DELETE");
    await resources.getResourceAccess("s1", "r1");
    expect(lastCall()[0]).toBe(`${BASE}/api/v1/sessions/s1/resources/r1/access`);
    await resources.recordResourceEvent("s1", "r1", "RESOURCE_OPENED", 1200);
    expect(JSON.parse(lastInit().body)).toEqual({ event_type: "RESOURCE_OPENED", duration_ms: 1200 });
    await resources.recordResourceEvent("s1", "r1", "RESOURCE_CLOSED");
    expect(JSON.parse(lastInit().body).duration_ms).toBe(0);
  });

  it("maps resource errors", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ detail: "bad" }, { ok: false, status: 400 }));
    await expect(resources.fetchSessionResources("s1")).rejects.toThrow("bad");
    await expect(resources.uploadSessionResource("s1", new FormData())).rejects.toThrow("bad");
    await expect(resources.addExternalLink("s1", {})).rejects.toThrow("bad");
    await expect(resources.deleteSessionResource("s1", "r1")).rejects.toThrow("bad");
    await expect(resources.getResourceAccess("s1", "r1")).rejects.toThrow("bad");
    await expect(resources.recordResourceEvent("s1", "r1", "X")).rejects.toThrow("bad");
  });
});

describe("teacher-actions client", () => {
  it("returns an empty case set for default sessions without network", async () => {
    await expect(teacherActions.fetchSessionCases("default-session")).resolves.toEqual({
      status: "success",
      count: 0,
      cases: [],
    });
    await expect(teacherActions.fetchSessionCases("")).resolves.toMatchObject({ count: 0 });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("fetches cases with a view filter and bearer token", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ token: "tok" }));
    globalThis.fetch.mockResolvedValue(jsonResponse({ cases: [] }));
    await teacherActions.fetchSessionCases("s1", "active");
    expect(lastCall()[0]).toBe(`${BASE}/api/v1/sessions/s1/cases?view=active`);
    expect(lastInit().headers.Authorization).toBe("Bearer tok");
  });

  it("falls back to empty auth when storage is malformed", async () => {
    sessionStorage.setItem("chronos_user", "{bad");
    globalThis.fetch.mockResolvedValue(jsonResponse({ cases: [] }));
    await teacherActions.fetchSessionCases("s1");
    expect(lastInit().headers.Authorization).toBeUndefined();
  });

  it("sends single and batch teacher actions", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ status: "success" }));
    await teacherActions.sendTeacherAction("s1", "u1", "message", "hello", { extra: 1 });
    expect(JSON.parse(lastInit().body)).toEqual({
      session_id: "s1",
      user_id: "u1",
      action: "message",
      action_type: "message",
      extra: 1,
      message_text: "hello",
    });
    await teacherActions.sendBatchTeacherAction("s1", {
      caseIds: ["c1"],
      participantIds: ["u1"],
      actionType: "resolve_case",
      note: "done",
      snoozeDurationMinutes: 5,
    });
    expect(JSON.parse(lastInit().body)).toEqual({
      session_id: "s1",
      case_ids: ["c1"],
      participant_ids: ["u1"],
      action_type: "resolve_case",
      note: "done",
      snooze_duration_minutes: 5,
    });
  });

  it("maps action errors", async () => {
    globalThis.fetch.mockResolvedValue(jsonResponse({ cases: [] }, { ok: false, statusText: "Bad" }));
    await expect(teacherActions.fetchSessionCases("s1")).rejects.toThrow(/Failed to fetch session cases/);
    globalThis.fetch.mockResolvedValue(jsonResponse({ detail: "no" }, { ok: false, statusText: "Bad" }));
    await expect(teacherActions.sendTeacherAction("s1", "u1", "message")).rejects.toThrow("no");
    globalThis.fetch.mockResolvedValue({
      ok: false,
      statusText: "Bad",
      json: vi.fn().mockRejectedValue(new Error("x")),
    });
    await expect(teacherActions.sendBatchTeacherAction("s1", { actionType: "x" })).rejects.toThrow("Bad");
  });
});
