import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ticketMock = vi.fn();
const tokenMock = vi.fn();
vi.mock("../api/ws-auth.js", () => ({
  getWebSocketTicket: (...args) => ticketMock(...args),
  getAuthToken: (...args) => tokenMock(...args),
}));

import useWebSocket from "../hooks/use-websocket.js";
import useTeacherWebSocket from "../hooks/use-teacher-websocket.js";
import useClassroomSimulator, { isSimulatedStudentId } from "../hooks/use-classroom-simulator.js";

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
  vi.stubGlobal("WebSocket", FakeWebSocket);
  ticketMock.mockReset().mockResolvedValue("wst_test");
  tokenMock.mockReset().mockReturnValue("");
});

afterEach(() => {
  vi.unstubAllGlobals();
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

  it("requests a teacher ticket for teacher URLs and uses tokens when ticket acquisition fails", async () => {
    ticketMock.mockRejectedValue(new Error("nope"));
    tokenMock.mockReturnValue("fallback-token");
    renderHook(() => useWebSocket("ws://api/ws/teacher/ses-1?x=1"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(latestSocket().url).toBe("ws://api/ws/teacher/ses-1?x=1&token=fallback-token");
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

  it("falls back to a token and reconnects on close", async () => {
    vi.useFakeTimers();
    ticketMock.mockRejectedValue(new Error("no ticket"));
    tokenMock.mockReturnValue("tok");
    renderHook(() => useTeacherWebSocket("ses-2"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(latestSocket().url).toBe("ws://localhost:8000/ws/teacher/ses-2?token=tok");
    const ws = latestSocket();
    act(() => ws.onclose());
    await act(async () => {
      vi.advanceTimersByTime(2500);
      await Promise.resolve();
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
  it("identifies simulated ids", () => {
    expect(isSimulatedStudentId("usr-sim-01")).toBe(true);
    expect(isSimulatedStudentId("sim_x")).toBe(true);
    expect(isSimulatedStudentId("usr-real")).toBe(false);
    expect(isSimulatedStudentId(null)).toBe(false);
  });

  it("opens 50 sockets and streams metrics", async () => {
    vi.useFakeTimers();
    renderHook(() => useClassroomSimulator("ses-1", true));
    expect(FakeWebSocket.instances).toHaveLength(50);
    expect(latestSocket().url).toContain("/ws/engagement/ses-1?token=mock-jwt:usr-sim-50");

    const ws = FakeWebSocket.instances[0];
    act(() => ws.open());
    act(() => vi.advanceTimersByTime(1000));
    expect(ws.sent).toHaveLength(1);
    const message = JSON.parse(ws.sent[0]);
    expect(message).toMatchObject({
      type: "metrics",
      session_id: "ses-1",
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
  });

  it("closes sockets when disabled or unmounted", () => {
    vi.useFakeTimers();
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
