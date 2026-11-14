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
      expect.objectContaining({ method: "POST" }),
    );

    hms.connected = true;
    rerender(<HMSMeeting userName="Ada" role="host" />);
    expect(await screen.findByRole("group", { name: /Room controls/i })).toBeInTheDocument();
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
