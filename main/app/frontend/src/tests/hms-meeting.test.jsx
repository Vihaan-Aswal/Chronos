import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hms = vi.hoisted(() => ({ connected: false, peers: [] }));
const actions = {
  join: vi.fn().mockResolvedValue(undefined),
  leave: vi.fn(),
  setLocalVideoEnabled: vi.fn().mockResolvedValue(undefined),
  setLocalAudioEnabled: vi.fn().mockResolvedValue(undefined),
  attachVideo: vi.fn(),
  detachVideo: vi.fn(),
};

vi.mock("@100mslive/react-sdk", () => ({
  selectIsConnectedToRoom: () => hms.connected,
  selectPeers: () => hms.peers,
  useHMSStore: (selector) => selector(),
  useHMSActions: () => actions,
}));

import HMSMeeting from "../meeting/hms-meeting.jsx";

const tokenResponse = {
  ok: true,
  json: async () => ({ token: "hms-token", room_id: "room-1" }),
};

beforeEach(() => {
  vi.clearAllMocks();
  hms.connected = false;
  hms.peers = [];
  sessionStorage.clear();
  sessionStorage.setItem("chronos_token", "tok");
  globalThis.fetch = vi.fn().mockResolvedValue(tokenResponse);
});

describe("hms meeting", () => {
  it("shows the opening state while the token is in flight", () => {
    globalThis.fetch = vi.fn(() => new Promise(() => {}));
    render(<HMSMeeting userName="Ada" role="host" />);
    expect(screen.getByRole("status")).toHaveTextContent(/Opening the video room/i);
  });

  it("joins with a server token and renders the room controls", async () => {
    const { rerender } = render(<HMSMeeting userName="Ada" role="host" />);
    await waitFor(() => expect(actions.join).toHaveBeenCalledWith(expect.objectContaining({ userName: "Ada", authToken: "hms-token" })));
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/hms-token"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );

    hms.connected = true;
    rerender(<HMSMeeting userName="Ada" role="host" />);
    expect(await screen.findByRole("group", { name: /Room controls/i })).toBeInTheDocument();
  });

  it("uses the authenticated meeting-token endpoint for a real session", async () => {
    render(<HMSMeeting sessionId="ses-1" userName="Ada" role="host" />);
    await waitFor(() => expect(actions.join).toHaveBeenCalled());

    expect(globalThis.fetch).toHaveBeenCalledWith(
      "http://localhost:8000/session/ses-1/meeting-token",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
    expect(actions.join).toHaveBeenCalledWith(
      expect.objectContaining({ authToken: "hms-token" }),
    );
  });

  it("admits a real-session guest before requesting the meeting token", async () => {
    render(<HMSMeeting sessionId="ses-1" userName="Ada" role="guest" />);
    await waitFor(() => expect(actions.join).toHaveBeenCalled());

    const admissionCall = globalThis.fetch.mock.calls.find(([url]) =>
      String(url).includes("/session/ses-1/admission"),
    );
    const tokenCall = globalThis.fetch.mock.calls.find(([url]) =>
      String(url).includes("/session/ses-1/meeting-token"),
    );

    expect(admissionCall[0]).toBe("http://localhost:8000/session/ses-1/admission");
    expect(admissionCall[1]).toEqual(
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: "{}",
      }),
    );
    expect(tokenCall[0]).toBe("http://localhost:8000/session/ses-1/meeting-token");
    expect(tokenCall[1]).toEqual(
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
      }),
    );
    expect(admissionCall[1].headers.Authorization).toBe("Bearer tok");
    expect(tokenCall[1].headers.Authorization).toBe("Bearer tok");
    expect(globalThis.fetch.mock.invocationCallOrder[0]).toBeLessThan(
      globalThis.fetch.mock.invocationCallOrder[1],
    );
  });

  it("does not request a meeting token when admission fails", async () => {
    globalThis.fetch = vi.fn((url) => {
      if (String(url).includes("/admission")) {
        return Promise.resolve({
          ok: false,
          json: async () => ({ detail: "You are not admitted to this session" }),
        });
      }
      return Promise.resolve(tokenResponse);
    });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(<HMSMeeting sessionId="ses-1" userName="Ada" role="guest" />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /not admitted to this session/i,
    );
    expect(
      globalThis.fetch.mock.calls.some(([url]) =>
        String(url).includes("/meeting-token"),
      ),
    ).toBe(false);
    expect(actions.join).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it("toggles audio and video and leaves the room", async () => {
    hms.connected = true;
    const onLeave = vi.fn();
    const user = userEvent.setup();
    render(<HMSMeeting userName="Ada" role="guest" onLeave={onLeave} />);
    await screen.findByRole("group", { name: /Room controls/i });

    await user.click(screen.getByRole("button", { name: /Mute microphone/i }));
    expect(actions.setLocalAudioEnabled).toHaveBeenCalledWith(false);
    expect(await screen.findByRole("button", { name: /Unmute microphone/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Turn camera off/i }));
    expect(actions.setLocalVideoEnabled).toHaveBeenCalledWith(false);
    expect(await screen.findByRole("button", { name: /Turn camera on/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Leave the room/i }));
    expect(actions.leave).toHaveBeenCalled();
    expect(onLeave).toHaveBeenCalled();
  });

  it("renders peer, simulated and overflow tiles for teachers", async () => {
    hms.connected = true;
    hms.peers = [
      { id: "p1", name: "Ada", isLocal: true },
      { id: "p2", name: "Bob", isLocal: false, videoTrack: "track-2" },
      { id: "p3", name: "Cleo", isLocal: false },
    ];
    const cameraStudents = [
      { userId: "u1", score: 0.9, stageStatus: "attentive", statusLabel: "Stable" },
      { userId: "u2", score: 0.4, stageStatus: "flagged", statusLabel: "Action required" },
      { userId: "usr-sim-01", isSimulated: true, score: 0.5, stageStatus: "attentive", statusLabel: "Stable" },
    ];
    render(<HMSMeeting userName="Ada" role="host" cameraStudents={cameraStudents} />);
    expect((await screen.findAllByText(/Bob/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/SIM/).length).toBeGreaterThan(0);
    expect(actions.attachVideo).toHaveBeenCalledWith("track-2", expect.any(HTMLVideoElement));
  });

  it("shows the error state and retries through reload", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ detail: "token service down" }),
    });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<HMSMeeting userName="Ada" role="host" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("token service down");
    expect(screen.getByText(/Class signals keep arriving/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry video/i })).toBeInTheDocument();
    consoleSpy.mockRestore();
  });

  it("reports a missing token and guest copy", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<HMSMeeting userName="Ada" role="guest" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/No token received/i);
    expect(screen.getByText(/Your signals keep arriving/i)).toBeInTheDocument();
    consoleSpy.mockRestore();
  });

  it("leaves when the page raises the declarative leave signal", async () => {
    hms.connected = true;
    const onLeave = vi.fn();
    const { rerender } = render(<HMSMeeting userName="Ada" role="host" onLeave={onLeave} leaveSignal={0} />);
    await screen.findByRole("group", { name: /Room controls/i });
    rerender(<HMSMeeting userName="Ada" role="host" onLeave={onLeave} leaveSignal={1} />);
    await waitFor(() => expect(actions.leave).toHaveBeenCalled());
    expect(onLeave).toHaveBeenCalled();
  });
});
