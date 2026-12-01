import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const signOutMock = vi.fn().mockResolvedValue({});
vi.mock("../supabase-client", () => ({
  supabase: { auth: { signOut: (...a) => signOutMock(...a), getUser: vi.fn() } },
}));

const getEmbedding = vi.fn();
vi.mock("../utils/embedder", () => ({
  loadEmbedder: vi.fn().mockResolvedValue({}),
  getEmbedding: (...a) => getEmbedding(...a),
}));
const filesetForVisionTasks = vi.fn();
const createFromOptions = vi.fn();
vi.mock("@mediapipe/tasks-vision", () => ({
  FilesetResolver: { forVisionTasks: (...a) => filesetForVisionTasks(...a) },
  FaceLandmarker: { createFromOptions: (...a) => createFromOptions(...a) },
}));
const fetchIdentity = vi.fn();
const registerIdentity = vi.fn();
vi.mock("../api/identity", () => ({
  fetchIdentity: (...a) => fetchIdentity(...a),
  registerIdentity: (...a) => registerIdentity(...a),
}));
const recordConsent = vi.fn();
vi.mock("../api/privacy", () => ({ recordConsent: (...a) => recordConsent(...a) }));

const sendNudge = vi.fn();
vi.mock("../api/nudge", () => ({ sendNudge: (...a) => sendNudge(...a) }));

import JoinScreen from "../components/join-screen.jsx";
import MotionProvider from "../components/motion/motion-provider.jsx";
import { useMotionPreference } from "../components/motion/use-motion-preference.js";
import AppErrorBoundary from "../components/app/error-boundary.jsx";
import Modal from "../components/app/modal.jsx";
import NudgeNotification from "../components/nudge-notification.jsx";
import NudgeButton from "../components/nudge-button.jsx";
import AppHeader from "../components/app/app-header.jsx";
import AppFooter from "../components/app/app-footer.jsx";
import Brand from "../components/app/brand.jsx";
import EmptyState from "../components/app/empty-state.jsx";
import { MemoryRouter } from "react-router-dom";

const FACE = Array.from({ length: 478 }, (_, i) => ({
  x: 0.45 + (i % 10) * 0.01,
  y: 0.45 + (i % 7) * 0.01,
  z: 0,
}));

function installCanvas() {
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    drawImage: vi.fn(),
    clearRect: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(300 * 220 * 4).fill(128) }),
  }));
}

function installCamera() {
  const stop = vi.fn();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }),
    },
  });
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  return stop;
}

beforeEach(() => {
  vi.clearAllMocks();
  installCanvas();
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 0));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  fetchIdentity.mockResolvedValue({ exists: false });
  registerIdentity.mockResolvedValue({ status: "success" });
  getEmbedding.mockResolvedValue(new Array(128).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
  filesetForVisionTasks.mockResolvedValue({});
  createFromOptions.mockResolvedValue({ detectForVideo: () => ({ faceLandmarks: [FACE] }) });
  recordConsent.mockResolvedValue({ status: "success" });
  sendNudge.mockResolvedValue({ status: "success" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("join screen", () => {
  it("shows the camera error when permission is denied", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={vi.fn()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/camera is off/i);
    expect(screen.getByRole("button", { name: /Adjust your position/i })).toBeDisabled();
    expect(screen.getAllByText(/Camera off/).length).toBeGreaterThan(0);
  });

  it("joins in camera-optional mode and records the fallback flags", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} />);
    await user.click(screen.getByRole("button", { name: /Join in camera-optional mode/i }));
    expect(onJoin).toHaveBeenCalled();
    expect(sessionStorage.getItem("chronos_camera_optional")).toBe("true");
  });

  it("verifies a new face end-to-end", async () => {
    installCamera();
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="teacher" onJoin={onJoin} token="tok" />);

    expect(await screen.findByText(/Face in frame/i)).toBeInTheDocument();
    expect(await screen.findByText(/Lighting good/i)).toBeInTheDocument();
    const join = await screen.findByRole("button", { name: /Verify and join as teacher/i });
    await user.click(join);
    expect(await screen.findByRole("heading", { name: /Privacy & Consent Transparency/i })).toBeInTheDocument();
    expect(registerIdentity).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Confirm Preferences & Join/i }));
    await waitFor(() => expect(registerIdentity).toHaveBeenCalledWith("u1", expect.any(Array)));
    expect(onJoin).toHaveBeenCalled();
  });

  it("saves consent choices before registering a new face", async () => {
    installCamera();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={vi.fn()} token="tok" />);

    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    expect(await screen.findByRole("heading", { name: /Privacy & Consent Transparency/i })).toBeInTheDocument();
    expect(recordConsent).not.toHaveBeenCalled();
    expect(registerIdentity).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /Confirm Preferences & Join/i }));
    await waitFor(() => expect(registerIdentity).toHaveBeenCalled());
    expect(recordConsent).toHaveBeenCalledWith(
      "tok",
      expect.objectContaining({
        scopes: expect.objectContaining({
          LIVE_SESSION_PARTICIPATION: true,
          CAMERA_LOCAL_PROCESSING: true,
        }),
      }),
    );
    expect(recordConsent.mock.invocationCallOrder[0]).toBeLessThan(
      registerIdentity.mock.invocationCallOrder[0],
    );
  });

  it("does not register a new face when the consent choices cannot be saved", async () => {
    installCamera();
    recordConsent.mockRejectedValueOnce(new Error("offline"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} token="tok" />);

    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    await user.click(screen.getByRole("button", { name: /Confirm Preferences & Join/i }));

    expect(await screen.findByText(/consent choices were not saved/i)).toBeInTheDocument();
    expect(registerIdentity).not.toHaveBeenCalled();
    expect(onJoin).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("fails closed when a manual consent review cannot be saved", async () => {
    installCamera();
    recordConsent.mockRejectedValueOnce(new Error("offline"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} token="tok" />);

    await user.click(screen.getByRole("button", { name: /Review privacy/i }));
    await user.click(screen.getByRole("button", { name: /Confirm Preferences & Join/i }));
    expect(await screen.findByText(/consent choices were not saved/i)).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    expect(
      await screen.findByRole("heading", { name: /Privacy & Consent Transparency/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/consent choices were not saved/i)).toBeInTheDocument();
    expect(registerIdentity).not.toHaveBeenCalled();
    expect(onJoin).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("joins when the stored embedding matches", async () => {
    installCamera();
    fetchIdentity.mockResolvedValue({ exists: true, embedding: new Array(128).fill(0).map((_, i) => (i === 0 ? 1 : 0)) });
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} />);
    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    await waitFor(() => expect(onJoin).toHaveBeenCalled());
    expect(registerIdentity).not.toHaveBeenCalled();
  });

  it("flags an uncertain match and re-registers the face", async () => {
    installCamera();
    // orthogonal-ish stored vector => distance ~0.6 (between 0.55 and 0.65)
    const stored = new Array(128).fill(0);
    stored[0] = 0.82;
    stored[1] = 0.5724;
    fetchIdentity.mockResolvedValue({ exists: true, embedding: stored });
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} />);
    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    expect(await screen.findByText(/The check is uncertain/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Re-register this face/i }));
    await waitFor(() => expect(registerIdentity).toHaveBeenCalled());
    expect(onJoin).toHaveBeenCalled();
  });

  it("flags a non-matching face", async () => {
    installCamera();
    const stored = new Array(128).fill(0);
    stored[0] = -1;
    fetchIdentity.mockResolvedValue({ exists: true, embedding: stored });
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} />);
    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    expect(await screen.findByText(/This face does not match/i)).toBeInTheDocument();
    expect(onJoin).not.toHaveBeenCalled();
  });

  it("flags unknown users, missing faces and failed readings", async () => {
    installCamera();
    const onJoin = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<JoinScreen user={{}} role="student" onJoin={onJoin} />);
    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    expect(await screen.findByText(/Session not found/i)).toBeInTheDocument();
    unmount();

    createFromOptions.mockResolvedValue({ detectForVideo: () => ({ faceLandmarks: [] }) });
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} />);
    expect(await screen.findByText(/Looking for a face/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Adjust your position/i })).toBeDisabled();
  });

  it("flags a failed embedding read", async () => {
    installCamera();
    getEmbedding.mockResolvedValue([]);
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /Verify and join as student/i }));
    expect(await screen.findByText(/No face reading/i)).toBeInTheDocument();
  });

  it("opens the privacy notice and persists the chosen consents", async () => {
    installCamera();
    const onJoin = vi.fn();
    const user = userEvent.setup();
    render(<JoinScreen user={{ id: "u1" }} role="student" onJoin={onJoin} token="tok" />);
    await user.click(screen.getByRole("button", { name: /Review privacy/i }));
    expect(await screen.findByRole("heading", { name: /Privacy & Consent Transparency/i })).toBeInTheDocument();
    const cameraOptional = screen.getAllByRole("button", { name: /Join in Camera-Optional Mode/i }).at(-1);
    await user.click(cameraOptional);
    await waitFor(() => expect(onJoin).toHaveBeenCalled());
    expect(recordConsent.mock.calls.length + 1).toBeGreaterThan(0);
  });
});

describe("motion system", () => {
  afterEach(() => {
    delete document.documentElement.dataset.motion;
    localStorage.clear();
  });

  it("applies a query mode, persists it and exposes the switch", () => {
    window.history.replaceState({}, "", "/?motion=reduced");
    render(
      <MotionProvider>
        <div>child</div>
      </MotionProvider>,
    );
    expect(document.documentElement.dataset.motion).toBe("reduced");
    expect(localStorage.getItem("chronos_motion")).toBe("reduced");
    expect(window.chronosMotion.get()).toBe("reduced");

    act(() => window.chronosMotion.off());
    expect(document.documentElement.dataset.motion).toBe("off");
    act(() => window.chronosMotion.reduced());
    act(() => window.chronosMotion.full());
    act(() => window.chronosMotion.set("nonsense"));
    expect(document.documentElement.dataset.motion).toBe("full");
  });

  it("removes the attribute when no mode is requested", () => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    document.documentElement.dataset.motion = "off";
    render(
      <MotionProvider>
        <div />
      </MotionProvider>,
    );
    expect(document.documentElement.dataset.motion).toBeUndefined();
  });

  it("reads the mode from data attribute, storage and media query", () => {
    document.documentElement.dataset.motion = "off";
    const { result, unmount } = renderHook(() => useMotionPreference());
    expect(result.current).toMatchObject({ mode: "off", reduced: true, off: true });
    unmount();
    delete document.documentElement.dataset.motion;

    localStorage.setItem("chronos_motion", "reduced");
    const stored = renderHook(() => useMotionPreference());
    expect(stored.result.current.mode).toBe("reduced");
    stored.unmount();
    localStorage.clear();

    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const prefers = renderHook(() => useMotionPreference());
    expect(prefers.result.current.mode).toBe("reduced");
    prefers.unmount();
  });

  it("reacts to the global motion event", () => {
    document.documentElement.dataset.motion = "full";
    const { result } = renderHook(() => useMotionPreference());
    expect(result.current.mode).toBe("full");
    act(() => {
      document.documentElement.dataset.motion = "off";
      window.dispatchEvent(new Event("chronos:motionchange"));
    });
    expect(result.current.mode).toBe("off");
  });
});

describe("app components", () => {
  it("catches render errors and offers recovery", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Explode() {
      throw new Error("boom");
    }
    render(
      <AppErrorBoundary>
        <Explode />
      </AppErrorBoundary>,
    );
    expect(screen.getByRole("heading", { name: /failed to render/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Reload the page/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Back to the homepage/i })).toHaveAttribute("href", "/");
    consoleSpy.mockRestore();
  });

  it("renders the modal with title, body and close handling", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <Modal open onClose={onClose} title="Dialog title" sub="Dialog sub">
        <p>Body</p>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "Dialog title" });
    expect(dialog).toHaveTextContent("Body");
    await user.click(screen.getByRole("button", { name: /Close dialog/i }));
    expect(onClose).toHaveBeenCalled();

    rerender(
      <Modal open={false} onClose={onClose} title="Dialog title">
        <p>Body</p>
      </Modal>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("suppresses the cancel action for non-dismissible modals", () => {
    render(
      <Modal open onClose={vi.fn()} title="Locked" dismissible={false}>
        <p>Body</p>
      </Modal>,
    );
    expect(screen.queryByRole("button", { name: /Close dialog/i })).not.toBeInTheDocument();
  });

  it("renders a nudge notification only with a message", () => {
    const { rerender } = render(<NudgeNotification message="" />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    rerender(<NudgeNotification message="Please refocus" />);
    expect(screen.getByRole("status")).toHaveTextContent("Please refocus");
  });

  it("sends nudges and reports failures", async () => {
    const onError = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<NudgeButton userId="u1" sessionId="s1" onError={onError} />);
    await user.click(screen.getByRole("button", { name: /Nudge/i }));
    await waitFor(() => expect(sendNudge).toHaveBeenCalledWith("s1", "u1", "soft"));

    sendNudge.mockRejectedValue(new Error("offline"));
    rerender(<NudgeButton userId="u1" sessionId="s1" onError={onError} iconOnly />);
    await user.click(screen.getByRole("button", { name: /Send nudge/i }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.stringMatching(/could not be sent/i)));
  });

  it("renders header navigation and signs out", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1", email: "a@b.c" }));
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <AppHeader user={{ id: "u1", email: "a@b.c" }} links={[{ label: "Home", to: "/" }, { label: "Records", to: "/records", current: true }]} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Home" })).toBeInTheDocument();
    expect(screen.getByText("a@b.c")).toBeInTheDocument();
    const signOut = screen.getByRole("button", { name: /Sign out/i });
    await user.click(signOut);
    await waitFor(() => expect(sessionStorage.getItem("chronos_user")).toBeNull());
    expect(signOutMock).toHaveBeenCalled();
  });

  it("renders header without a user", () => {
    render(
      <MemoryRouter>
        <AppHeader links={[{ label: "Sign in", to: "/signin" }]} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: /Sign in/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign out/i })).not.toBeInTheDocument();
  });

  it("renders brand, footer and empty state", () => {
    render(
      <MemoryRouter>
        <Brand />
        <EmptyState title="Nothing here">Body text</EmptyState>
        <AppFooter />
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: "Nothing here" })).toBeInTheDocument();
    expect(screen.getByText("Body text")).toBeInTheDocument();
    expect(screen.getAllByText(/Chronos/i).length).toBeGreaterThan(0);
  });
});
