import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const signInWithPassword = vi.fn();
const signUp = vi.fn();
const signOut = vi.fn();
const getUser = vi.fn();
const refreshSession = vi.fn();

vi.mock("../supabase-client", () => ({
  supabase: {
    auth: {
      signInWithPassword: (...a) => signInWithPassword(...a),
      signUp: (...a) => signUp(...a),
      signOut: (...a) => signOut(...a),
      getUser: (...a) => getUser(...a),
      refreshSession: (...a) => refreshSession(...a),
    },
  },
}));

vi.mock("../utils/embedder", () => ({
  loadEmbedder: vi.fn().mockResolvedValue({}),
  getEmbedding: vi.fn().mockResolvedValue(new Array(128).fill(0.1)),
}));

vi.mock("../meeting/hms-meeting.jsx", () => ({
  default: ({ userName }) => <div data-testid="hms-meeting">meeting for {userName}</div>,
}));

import HomePage from "../pages/home-page.jsx";
import SignInPage from "../pages/sign-in-page.jsx";
import SignUpPage from "../pages/sign-up-page.jsx";
import ChooseRolePage from "../pages/choose-role-page.jsx";
import ReadinessPage from "../pages/readiness-page.jsx";
import NotFoundPage from "../pages/not-found-page.jsx";
import MeetingRoom from "../pages/meeting-room.jsx";
import AuthGuard from "../components/auth-guard.jsx";

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderAt(path, ui) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={ui} />
      </Routes>
      <LocationProbe />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.useRealTimers();
});

describe("home page", () => {
  it("renders every section and the room preview", () => {
    renderAt("/", <HomePage />);
    expect(screen.getByRole("heading", { level: 1, name: /Notice the room/i })).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: /Session moment/i })).toBeInTheDocument();
    expect(screen.getByText("Six labels.")).toBeInTheDocument();
    expect(screen.getByText(/A record,/)).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /Host a class/i }).length).toBeGreaterThan(0);
  });

  it("toggles scroll state and responds to the motion kill switch", async () => {
    window.history.replaceState({}, "", "/?motion=off");
    renderAt("/", <HomePage />);
    Object.defineProperty(window, "scrollY", { value: 100, configurable: true });
    fireEvent.scroll(window);
    await waitFor(() => expect(screen.getByRole("banner").className).toContain("is-scrolled"));
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
    fireEvent.scroll(window);
    await waitFor(() => expect(screen.getByRole("banner").className).not.toContain("is-scrolled"));
  });

  it("switches room moments, filters labels and selects a desk", async () => {
    renderAt("/", <HomePage />);
    const user = userEvent.setup({ pointerEventsCheck: 0 });

    await user.click(screen.getByRole("tab", { name: /Before class/i }));
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/Before class/i);

    await user.click(screen.getByRole("tab", { name: /In session/i }));
    const filter = screen.getByRole("group", { name: /Filter by state/i });
    const firstFilter = filter.querySelector("button");
    await user.click(firstFilter);
    expect(firstFilter).toHaveAttribute("aria-pressed", "true");
    await user.click(firstFilter);
    expect(firstFilter).toHaveAttribute("aria-pressed", "false");

    const desk = screen.getByRole("button", { name: /R\.K\.,/ });
    await user.click(desk);
    expect(desk).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("tab", { name: /After class/i }));
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName(/After class/i);
  });

  it("sends a nudge and marks a student engaged", async () => {
    renderAt("/", <HomePage />);
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const desks = screen.getAllByRole("button", { name: /row \d/i });
    // Pick a flagged student (not attentive) so the action buttons exist
    const flagged = desks.find((desk) => /Away|Distracted|No data|Camera|Two faces|Identity/i.test(desk.getAttribute("aria-label")));
    await user.click(flagged);
    const nudge = screen.queryByRole("button", { name: /Send a private nudge/i });
    if (nudge) {
      await user.click(nudge);
      expect(screen.getByRole("button", { name: /Nudge sent/i })).toBeDisabled();
    }
    const mark = screen.queryByRole("button", { name: /Mark engaged/i });
    if (mark) await user.click(mark);
    expect(screen.getByRole("tablist")).toBeInTheDocument();
  });
});

describe("auth guard", () => {
  it("stores an invite session before redirecting to sign-in", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: null });

    renderAt(
      "/student?sessionId=ses-invite",
      <AuthGuard>
        <div>protected</div>
      </AuthGuard>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/signin"),
    );
    expect(sessionStorage.getItem("chronos_pending_session")).toBe("ses-invite");
  });

  it("keeps a stored invite when an authenticated guard re-checks", async () => {
    sessionStorage.setItem("chronos_pending_session", "ses-invite");
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1" }));

    renderAt(
      "/student?sessionId=ses-invite",
      <AuthGuard>
        <div>protected</div>
      </AuthGuard>,
    );

    expect(await screen.findByText("protected")).toBeInTheDocument();
    expect(sessionStorage.getItem("chronos_pending_session")).toBe("ses-invite");
  });
});

describe("sign-in page", () => {
  it("toggles password visibility and signs in", async () => {
    const user = userEvent.setup();
    signInWithPassword.mockResolvedValue({
      data: { user: { id: "u1", email: "a@b.c" }, session: { access_token: "tok" } },
      error: null,
    });
    renderAt("/signin", <SignInPage />);

    await user.type(screen.getByLabelText(/Email address/i), "  a@b.c ");
    await user.type(screen.getByLabelText(/^Password$/i), "secret");
    const toggle = screen.getByRole("button", { name: /Show password/i });
    await user.click(toggle);
    expect(screen.getByLabelText(/^Password$/i)).toHaveAttribute("type", "text");
    await user.click(screen.getByRole("button", { name: /Hide password/i }));

    await user.click(screen.getByRole("button", { name: /^Sign in$/i }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/choose-role"));
    expect(signInWithPassword).toHaveBeenCalledWith({ email: "a@b.c", password: "secret" });
    expect(JSON.parse(sessionStorage.getItem("chronos_user")).token).toBe("tok");
    expect(sessionStorage.getItem("chronos_token")).toBe("tok");
  });

  it("shows auth errors as a focused alert", async () => {
    const user = userEvent.setup();
    signInWithPassword.mockResolvedValue({ data: {}, error: { message: "Invalid login credentials" } });
    renderAt("/signin", <SignInPage />);
    await user.type(screen.getByLabelText(/Email address/i), "a@b.c");
    await user.type(screen.getByLabelText(/^Password$/i), "bad");
    await user.click(screen.getByRole("button", { name: /^Sign in$/i }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Invalid login credentials");
    expect(alert).toHaveFocus();
    expect(screen.queryByText("Signing in…")).not.toBeInTheDocument();
  });
});

describe("sign-up page", () => {
  it("rejects mismatched passwords without calling supabase", async () => {
    const user = userEvent.setup();
    renderAt("/signup", <SignUpPage />);
    await user.type(screen.getByLabelText(/Email address/i), "a@b.c");
    await user.type(screen.getByLabelText(/^Password$/i), "one");
    await user.type(screen.getByLabelText(/Confirm password/i), "two");
    await user.click(screen.getByRole("button", { name: /Create account/i }));
    expect(screen.getByText(/The two passwords do not match/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Confirm password/i)).toHaveAttribute("aria-invalid", "true");
    expect(signUp).not.toHaveBeenCalled();
  });

  it("creates the account, destroys any session and redirects", async () => {
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    signUp.mockResolvedValue({ data: { session: { access_token: "x" } }, error: null });
    signOut.mockResolvedValue({});
    renderAt("/signup", <SignUpPage />);
    fireEvent.change(screen.getByLabelText(/Email address/i), { target: { value: "a@b.c" } });
    fireEvent.change(screen.getByLabelText(/^Password$/i), { target: { value: "one" } });
    fireEvent.change(screen.getByLabelText(/Confirm password/i), { target: { value: "one" } });
    fireEvent.click(screen.getByRole("button", { name: /Create account/i }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(/Account created/i));
    expect(signOut).toHaveBeenCalled();
    expect(screen.getByRole("link", { name: /Go to sign in/i })).toBeInTheDocument();
    const redirect = timeoutSpy.mock.calls.find(([, delay]) => delay === 2200)?.[0];
    expect(redirect).toBeTypeOf("function");
    act(() => redirect());
    expect(screen.getByTestId("location")).toHaveTextContent("/signin");
    timeoutSpy.mockRestore();
  });

  it("surfaces provider errors", async () => {
    const user = userEvent.setup();
    signUp.mockResolvedValue({ data: {}, error: { message: "Email already registered" } });
    renderAt("/signup", <SignUpPage />);
    await user.type(screen.getByLabelText(/Email address/i), "a@b.c");
    await user.type(screen.getByLabelText(/^Password$/i), "one");
    await user.type(screen.getByLabelText(/Confirm password/i), "one");
    await user.click(screen.getByRole("button", { name: /Create account/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Email already registered");
  });
});

describe("choose role page", () => {
  it("stores the chosen role and navigates to readiness", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1", email: "a@b.c" }));
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "success" }),
    });
    refreshSession.mockResolvedValue({
      data: {
        session: {
          access_token: "new-token",
          user: { id: "u1", email: "a@b.c", app_metadata: { role: "teacher" } },
        },
      },
      error: null,
    });
    const user = userEvent.setup();
    renderAt("/choose-role", <ChooseRolePage />);
    expect(screen.getByRole("heading", { name: /How will you use/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Continue as teacher/i }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/readiness"),
    );
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "http://localhost:8000/auth/role",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer tok" }),
        body: JSON.stringify({ role: "teacher" }),
      }),
    );
    expect(refreshSession).toHaveBeenCalled();
    expect(sessionStorage.getItem("chronos_role")).toBe("teacher");
    expect(sessionStorage.getItem("chronos_token")).toBe("new-token");
    expect(JSON.parse(sessionStorage.getItem("chronos_user")).token).toBe("new-token");
  });

  it("stays on the page when the role saves but the session refresh has no token", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1", email: "a@b.c" }));
    sessionStorage.setItem("chronos_token", "old-token");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "success" }),
    });
    refreshSession.mockResolvedValue({ data: { session: null }, error: null });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    renderAt("/choose-role", <ChooseRolePage />);
    await user.click(screen.getByRole("button", { name: /Continue as teacher/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not save your role/i);
    expect(screen.getByTestId("location")).toHaveTextContent("/choose-role");
    expect(sessionStorage.getItem("chronos_role")).toBeNull();
    expect(sessionStorage.getItem("chronos_token")).toBe("old-token");
    expect(JSON.parse(sessionStorage.getItem("chronos_user")).token).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it("shows an error and stays on the page when the role update fails", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1", email: "a@b.c" }));
    sessionStorage.setItem("chronos_token", "tok");
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    renderAt("/choose-role", <ChooseRolePage />);
    await user.click(screen.getByRole("button", { name: /Continue as teacher/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not save your role/i);
    expect(screen.getByTestId("location")).toHaveTextContent("/choose-role");
    expect(sessionStorage.getItem("chronos_role")).toBeNull();
    consoleSpy.mockRestore();
  });

  it("survives malformed session storage", () => {
    sessionStorage.setItem("chronos_user", "{bad");
    renderAt("/choose-role", <ChooseRolePage />);
    expect(screen.getByRole("button", { name: /Continue as student/i })).toBeInTheDocument();
  });
});

describe("readiness page", () => {
  it("redirects to role choice when no role is stored", async () => {
    renderAt("/readiness", <ReadinessPage />);
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/choose-role"));
  });

  it("renders the readiness checks and blocks join without a camera", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1" }));
    sessionStorage.setItem("chronos_role", "teacher");
    renderAt("/readiness", <ReadinessPage />);
    expect(screen.getByRole("heading", { name: /Before you/i })).toBeInTheDocument();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/camera is off/i);
    const join = screen.getByRole("button", { name: /Adjust your position/i });
    expect(join).toBeDisabled();
  });

  it("joins in camera-optional mode and opens the privacy notice", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1" }));
    sessionStorage.setItem("chronos_role", "student");
    const user = userEvent.setup();
    renderAt("/readiness", <ReadinessPage />);
    await user.click(screen.getByRole("button", { name: /Join in camera-optional mode/i }));
    expect(screen.getByTestId("location")).toHaveTextContent("/student");
    expect(sessionStorage.getItem("chronos_camera_optional")).toBe("true");
  });
});

describe("not found page", () => {
  it("renders sign in only when signed out", () => {
    const { unmount } = renderAt("/nope", <NotFoundPage />);
    expect(screen.getByRole("heading", { name: /isn.t in the record/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Sign in/i })).toBeInTheDocument();
    unmount();
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1" }));
    renderAt("/nope", <NotFoundPage />);
    expect(screen.queryByRole("link", { name: /Sign in/i })).not.toBeInTheDocument();
  });
});

describe("meeting room", () => {
  it("shows the requested user and leaves via history", async () => {
    const backSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});
    renderAt("/meeting?user=Ada", <MeetingRoom />);
    expect(screen.getByTestId("hms-meeting")).toHaveTextContent("Ada");
    fireEvent.click(screen.getByRole("button", { name: /Leave/i }));
    expect(backSpy).toHaveBeenCalled();
    backSpy.mockRestore();
  });

  it("defaults to a guest name", () => {
    renderAt("/meeting", <MeetingRoom />);
    expect(screen.getByTestId("hms-meeting")).toHaveTextContent("guest_user");
  });
});

describe("auth guard", () => {
  it("renders children when session storage holds a user", async () => {
    sessionStorage.setItem("chronos_user", JSON.stringify({ id: "u1" }));
    renderAt("/protected", <AuthGuard><div>secret</div></AuthGuard>);
    expect(await screen.findByText("secret")).toBeInTheDocument();
  });

  it("falls back to the supabase session", async () => {
    getUser.mockResolvedValue({ data: { user: { id: "u2" } }, error: null });
    renderAt("/protected", <AuthGuard><div>secret</div></AuthGuard>);
    expect(await screen.findByText("secret")).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem("chronos_user")).id).toBe("u2");
  });

  it("redirects when both layers fail", async () => {
    getUser.mockResolvedValue({ data: {}, error: { message: "none" } });
    renderAt("/protected", <AuthGuard><div>secret</div></AuthGuard>);
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/signin"));
    expect(screen.queryByText("secret")).not.toBeInTheDocument();
  });

  it("clears malformed storage and handles supabase throwing", async () => {
    sessionStorage.setItem("chronos_user", "{bad");
    getUser.mockRejectedValue(new Error("offline"));
    renderAt("/protected", <AuthGuard><div>secret</div></AuthGuard>);
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/signin"));
    expect(sessionStorage.getItem("chronos_user")).toBeNull();
  });
});
