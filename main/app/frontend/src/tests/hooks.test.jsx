import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ticketMock = vi.fn();
vi.mock("../api/ws-auth.js", () => ({
  getWebSocketTicket: (...args) => ticketMock(...args),
  getAuthToken: () => "",
}));

import useWebSocket from "../hooks/use-websocket.js";
import useTeacherWebSocket from "../hooks/use-teacher-websocket.js";
import useClassroomSimulator, {
  canRunClassroomSimulator,
  isSimulatedStudentId,
} from "../hooks/use-classroom-simulator.js";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.close = vi.fn(() => {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.();
    });
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  emit(data) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }

  send(payload) {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("not open");
    this.sent.push(payload);
  }
}

function latestSocket() {
  return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  sessionStorage.clear();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  ticketMock.mockReset().mockResolvedValue("wst_test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("useWebSocket", () => {
  it("appends a ticket and reports connection state", async () => {
    const onMessage = vi.fn();
    const { result } = renderHook(() => useWebSocket("ws://api/ws/engagement/ses-1", onMessage));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = latestSocket();
    expect(ws.url).toBe("ws://api/ws/engagement/ses-1?ticket=wst_test");
    expect(ticketMock).toHaveBeenCalledWith("ses-1", "engagement");

    act(() => ws.open());
    expect(result.current.connected).toBe(true);

    act(() => ws.emit({ type: "hello" }));
    expect(onMessage).toHaveBeenCalledWith({ type: "hello" });
  });

  it("retries the ticket without putting a token in the URL", async () => {
    vi.useFakeTimers();
    ticketMock
      .mockRejectedValueOnce(new Error("nope"))
      .mockResolvedValue("wst_retry");
    renderHook(() => useWebSocket("ws://api/ws/teacher/ses-1?x=1"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(latestSocket().url).toBe("ws://api/ws/teacher/ses-1?x=1&ticket=wst_retry");
    expect(ticketMock).toHaveBeenCalledWith("ses-1", "teacher");
  });

  it("leaves authenticated URLs untouched and skips empty urls", async () => {
    renderHook(() => useWebSocket(""));
    expect(FakeWebSocket.instances).toHaveLength(0);

    renderHook(() => useWebSocket("ws://api/ws/engagement/ses-1?ticket=already"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(latestSocket().url).toBe("ws://api/ws/engagement/ses-1?ticket=already");
    expect(ticketMock).not.toHaveBeenCalled();
  });

  it("sends only while open and survives parse errors", async () => {
    const { result } = renderHook(() => useWebSocket("ws://api/ws/engagement/ses-1"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = latestSocket();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    act(() => result.current.send({ a: 1 }));
    expect(ws.sent).toEqual([]);

    act(() => ws.open());
    act(() => result.current.send({ a: 1 }));
    expect(ws.sent).toEqual([JSON.stringify({ a: 1 })]);

    act(() => ws.emit("not-json"));
    expect(consoleSpy).toHaveBeenCalledWith("WS parse error", expect.any(Error));

    ws.send = vi.fn(() => {
      throw new Error("boom");
    });
    act(() => result.current.send({ b: 2 }));
    expect(consoleSpy).toHaveBeenCalledWith("WS send error:", expect.any(Error));
    consoleSpy.mockRestore();
  });

  it("keeps the send callback stable across renders", async () => {
    const { result, rerender } = renderHook(() => useWebSocket("ws://api/ws/engagement/ses-1"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const firstSend = result.current.send;
    rerender();
    expect(result.current.send).toBe(firstSend);
  });

  it("reconnects after close and disconnects on unmount", async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useWebSocket("ws://api/ws/engagement/ses-1"));
    await act(async () => {
      await Promise.resolve();
    });
    const ws = latestSocket();
    act(() => ws.open());
    expect(result.current.connected).toBe(true);
    act(() => ws.onclose());
    expect(result.current.connected).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(2500);
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1);

    unmount();
    expect(FakeWebSocket.instances.some((socket) => socket.close.mock.calls.length > 0)).toBe(true);
  });
});

describe("useTeacherWebSocket", () => {
  it("does nothing without a session id", () => {
    renderHook(() => useTeacherWebSocket(null));
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("normalises every server message type into student state", async () => {
    const { result } = renderHook(() => useTeacherWebSocket("ses-1"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = latestSocket();
    expect(ws.url).toBe("ws://localhost:8000/ws/teacher/ses-1?ticket=wst_test");
    act(() => ws.open());
    expect(result.current.connected).toBe(true);

    act(() => ws.emit({ type: "cases_update", cases: [{ case_id: "c1" }] }));
    expect(result.current.cases).toEqual([{ case_id: "c1" }]);

    // Messages without an id are ignored
    act(() => ws.emit({ type: "metrics" }));

    act(() =>
      ws.emit({
        type: "metrics",
        user_id: "u1",
        score: 0.5,
        timestamp: "t1",
        head_pose: { yaw: 1 },
        is_simulated: true,
      }),
    );
    expect(result.current.students.u1).toMatchObject({
      score: 0.5,
      headPose: { yaw: 1 },
      isSimulated: true,
      presence: "unknown",
      identityStatus: "checking",
    });

    act(() => ws.emit({ type: "OBSERVATION_SAMPLE", participant_id: "u1", payload: { head_pose: { yaw: 2 } } }));
    expect(result.current.students.u1.headPose).toEqual({ yaw: 2 });

    act(() => ws.emit({ type: "multi_face_detected", user_id: "u2", face_count: 2 }));
    expect(result.current.students.u2.multiFaceDetected).toBe(true);

    act(() => ws.emit({ type: "auto_disengaged", user_id: "u3", strike_count: 3 }));
    expect(result.current.students.u3).toMatchObject({ strikes: 3, disengaged: true });

    act(() => ws.emit({ type: "identity_update", user_id: "u4", identity_status: "mismatch", identity_mismatch_count: 2 }));
    expect(result.current.students.u4).toMatchObject({ identityStatus: "mismatch", identityMismatchCount: 2 });

    act(() =>
      ws.emit({
        type: "WINDOW_FINALIZED",
        user_id: "u5",
        warning_streak: 2,
        clean_streak: 1,
        observation_state: "VALID",
        classification: "VALID_WARNING",
        attention_pattern: "DISTRACTED",
        case_state: "MONITOR",
      }),
    );
    expect(result.current.students.u5).toMatchObject({
      warningStreak: 2,
      caseState: "MONITOR",
      classification: "VALID_WARNING",
    });

    act(() => ws.emit({ type: "active_presence_passed", user_id: "u6" }));
    expect(result.current.students.u6).toMatchObject({ livenessVerified: true, activePresenceState: "PASSED" });

    act(() => ws.emit({ type: "active_presence_quality_fail", user_id: "u7", reason: "blur" }));
    expect(result.current.students.u7).toMatchObject({ livenessFailed: true, activePresenceState: "QUALITY_FAIL" });

    act(() => ws.emit({ type: "active_presence_timed_out", user_id: "u8" }));
    expect(result.current.students.u8.activePresenceState).toBe("TIMED_OUT");

    act(() => ws.emit({ type: "active_presence_declined", user_id: "u9" }));
    expect(result.current.students.u9.activePresenceState).toBe("DECLINED");

    act(() => ws.emit({ type: "active_presence_manual_review", user_id: "u10" }));
    expect(result.current.students.u10.activePresenceState).toBe("MANUAL_REVIEW");

    act(() => ws.emit({ type: "unknown_type", user_id: "u11", custom: 1 }));
    expect(result.current.students.u11.custom).toBe(1);

    // Simulated flag sticks across later messages
    act(() => ws.emit({ type: "identity_update", user_id: "u1" }));
    expect(result.current.students.u1.isSimulated).toBe(true);

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    act(() => ws.emit("bad-json"));
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it("reads WINDOW_FINALIZED state from payload and projection", async () => {
    const { result } = renderHook(() => useTeacherWebSocket("ses-1"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const ws = latestSocket();
    act(() => ws.open());

    act(() =>
      ws.emit({
        type: "WINDOW_FINALIZED",
        user_id: "u-nested",
        timestamp: "t-nested",
        payload: {
          warning_streak: 4,
          clean_streak: 0,
          observation_state: "VALID",
          classification: "VALID_WARNING",
          attention_pattern: "DISTRACTED",
        },
        projection: {
          case_state: "ACTION_REQUIRED",
          warning_streak: 4,
        },
      }),
    );

    expect(result.current.students["u-nested"]).toMatchObject({
      warningStreak: 4,
      cleanStreak: 0,
      observationState: "VALID",
      classification: "VALID_WARNING",
      attentionPattern: "DISTRACTED",
      caseState: "ACTION_REQUIRED",
      timestamp: "t-nested",
    });
  });

  it("retries the ticket and reconnects on close", async () => {
    vi.useFakeTimers();
    ticketMock
      .mockRejectedValueOnce(new Error("no ticket"))
      .mockResolvedValue("wst_test");
    renderHook(() => useTeacherWebSocket("ses-2"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(latestSocket().url).toBe("ws://localhost:8000/ws/teacher/ses-2?ticket=wst_test");
    const ws = latestSocket();
    act(() => ws.onclose());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
  });

  it("exposes the case setter", async () => {
    const { result } = renderHook(() => useTeacherWebSocket("ses-3"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => result.current.setCases([{ case_id: "manual" }]));
    expect(result.current.cases).toEqual([{ case_id: "manual" }]);
  });
});

describe("useClassroomSimulator", () => {
  it("gates the simulator behind the dev flag and a teacher session", () => {
    expect(
      canRunClassroomSimulator({
        isProduction: true,
        enabledFlag: "true",
        role: "teacher",
      }),
    ).toBe(false);
    expect(
      canRunClassroomSimulator({
        isProduction: false,
        enabledFlag: undefined,
        role: "teacher",
      }),
    ).toBe(false);
    expect(
      canRunClassroomSimulator({
        isProduction: false,
        enabledFlag: "true",
        role: "student",
      }),
    ).toBe(false);
    expect(
      canRunClassroomSimulator({
        isProduction: false,
        enabledFlag: "true",
        role: "teacher",
      }),
    ).toBe(true);
  });

  it("identifies simulated ids", () => {
    expect(isSimulatedStudentId("usr-sim-01")).toBe(true);
    expect(isSimulatedStudentId("sim_x")).toBe(true);
    expect(isSimulatedStudentId("usr-real")).toBe(false);
    expect(isSimulatedStudentId(null)).toBe(false);
  });

  it("opens 50 sockets and streams metrics", async () => {
    vi.useFakeTimers();
    vi.stubEnv("VITE_ENABLE_CLASSROOM_SIMULATOR", "true");
    sessionStorage.setItem("chronos_role", "teacher");
    renderHook(() => useClassroomSimulator("ses-1", true));
    expect(FakeWebSocket.instances).toHaveLength(50);
    expect(latestSocket().url).toContain(
      "/ws/engagement/ses-1?token=mock-jwt:usr-sim-50:ten-00000001:student",
    );

    const ws = FakeWebSocket.instances[0];
    act(() => ws.open());
    act(() => vi.advanceTimersByTime(1000));
    expect(ws.sent).toHaveLength(1);
    const message = JSON.parse(ws.sent[0]);
    expect(message).toMatchObject({
      type: "metrics",
      session_id: "ses-1",
      tenant_id: "ten-00000001",
      user_id: "usr-sim-01",
      is_simulated: true,
      is_demo: true,
    });

    // Correlated outage window surfaces a network reason for students 21-30
    const outage = FakeWebSocket.instances[20];
    act(() => outage.open());
    for (let i = 0; i < 15; i += 1) {
      act(() => vi.advanceTimersByTime(1000));
    }
    const last = JSON.parse(outage.sent[outage.sent.length - 1]);
    expect(last.score).toBeGreaterThanOrEqual(0.1);
    expect(outage.sent.length).toBe(15);
    expect(last.payload).toMatchObject({
      usable: false,
      camera_active: true,
      cue_away: false,
      technical_reasons: expect.arrayContaining(["NETWORK_DISCONNECTED"]),
    });
  });

  it("uses the signed-in user's tenant id for simulator sockets", () => {
    vi.useFakeTimers();
    vi.stubEnv("VITE_ENABLE_CLASSROOM_SIMULATOR", "true");
    sessionStorage.setItem("chronos_role", "teacher");
    sessionStorage.setItem(
      "chronos_user",
      JSON.stringify({ app_metadata: { tenant_id: "ten-custom-01" } }),
    );

    renderHook(() => useClassroomSimulator("ses-1", true));

    expect(latestSocket().url).toContain(
      "mock-jwt:usr-sim-50:ten-custom-01:student",
    );
    const ws = FakeWebSocket.instances[0];
    act(() => ws.open());
    act(() => vi.advanceTimersByTime(1000));
    expect(JSON.parse(ws.sent[0]).tenant_id).toBe("ten-custom-01");
  });

  it("emits classifier-ready cue-away samples for distracted students", () => {
    vi.useFakeTimers();
    vi.stubEnv("VITE_ENABLE_CLASSROOM_SIMULATOR", "true");
    sessionStorage.setItem("chronos_role", "teacher");

    renderHook(() => useClassroomSimulator("ses-1", true));

    // Student 4 is in its distracted phase on the first tick.
    const ws = FakeWebSocket.instances[3];
    act(() => ws.open());
    act(() => vi.advanceTimersByTime(1000));
    const { payload } = JSON.parse(ws.sent[0]);

    expect(payload.yaw_deg).toBeLessThanOrEqual(-20);
    expect(payload.cue_away).toBe(true);
    expect(payload.orientation_away).toBe(true);
    expect(payload.usable).toBe(true);
    expect(payload.camera_active).toBe(true);
    expect(payload.technical_reasons).toEqual([]);

    // Matches UsableSegmentClassifier: a usable segment with a top-level cue
    // or a yaw beyond the 20-degree threshold is cue-away.
    expect(
      payload.usable &&
        (payload.cue_away || Math.abs(payload.yaw_deg) >= 20),
    ).toBe(true);

    act(() => vi.advanceTimersByTime(1000));
    const technical = JSON.parse(ws.sent[1]).payload;
    expect(technical).toMatchObject({
      usable: false,
      camera_active: false,
      cue_away: false,
    });
  });

  it("does not open sockets without the flag or for a student", () => {
    sessionStorage.setItem("chronos_role", "teacher");
    renderHook(() => useClassroomSimulator("ses-1", true));
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(FakeWebSocket.instances.some((ws) => ws.url.includes("mock-jwt:"))).toBe(false);

    vi.stubEnv("VITE_ENABLE_CLASSROOM_SIMULATOR", "true");
    sessionStorage.setItem("chronos_role", "student");
    renderHook(() => useClassroomSimulator("ses-1", true));
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("closes sockets when disabled or unmounted", () => {
    vi.useFakeTimers();
    vi.stubEnv("VITE_ENABLE_CLASSROOM_SIMULATOR", "true");
    sessionStorage.setItem("chronos_role", "teacher");
    const { rerender, unmount } = renderHook(
      ({ enabled }) => useClassroomSimulator("ses-1", enabled),
      { initialProps: { enabled: true } },
    );
    expect(FakeWebSocket.instances).toHaveLength(50);
    const ws = FakeWebSocket.instances[0];
    rerender({ enabled: false });
    expect(ws.close).toHaveBeenCalled();
    unmount();
  });
});
