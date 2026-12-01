import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const trackerInstances = vi.hoisted(() => []);

vi.mock("../supabase-client", () => ({ supabase: { auth: { signOut: vi.fn() } } }));
vi.mock("../api/ws-auth.js", () => ({
  getWebSocketTicket: vi.fn().mockResolvedValue("wst_test"),
  getAuthToken: vi.fn().mockReturnValue("tok"),
}));
vi.mock("../observation/browser-visibility-tracker.js", () => ({
  BrowserVisibilityTracker: class BrowserVisibilityTrackerMock {
    constructor(options) {
      this.options = options;
      this.start = vi.fn();
      this.stop = vi.fn();
      this.recordExternalResourceClick = vi.fn();
      trackerInstances.push(this);
    }
  },
}));
vi.mock("../utils/embedder", () => ({
  loadEmbedder: vi.fn().mockResolvedValue({}),
}));
vi.mock("../api/identity", () => ({
  fetchIdentity: vi.fn().mockResolvedValue({ exists: false }),
}));
vi.mock("../meeting/hms-meeting.jsx", () => ({
  default: () => <div data-testid="hms-meeting" />,
}));
vi.mock("../api/resources.js", () => ({
  fetchSessionResources: vi.fn().mockResolvedValue([]),
  getResourceAccess: vi.fn(),
  recordResourceEvent: vi.fn(),
}));
vi.mock("../components/assessment/answer-submission-panel.jsx", () => ({
  default: () => <div data-testid="answers" />,
}));

import StudentPage from "../pages/student-page.jsx";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.close = vi.fn(() => {
      this.readyState = FakeWebSocket.CLOSED;
    });
    FakeWebSocket.instances.push(this);
  }
}

describe("student page sockets and visibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    trackerInstances.length = 0;
    sessionStorage.clear();
    sessionStorage.setItem(
      "chronos_user",
      JSON.stringify({ id: "u1", email: "student@x.test" }),
    );
    sessionStorage.setItem("chronos_token", "tok");
    sessionStorage.setItem("chronos_role", "student");
    sessionStorage.setItem("chronos_camera_optional", "true");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({}),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens one socket and creates one visibility tracker", async () => {
    render(
      <MemoryRouter initialEntries={["/student?preview=live&sessionId=ses-1"]}>
        <Routes>
          <Route path="/student" element={<StudentPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitFor(() => expect(trackerInstances).toHaveLength(1));
    expect(FakeWebSocket.instances[0].url).toContain("/ws/engagement/ses-1");
    expect(trackerInstances[0].start).toHaveBeenCalledTimes(1);
  });

  it("shows the welcome-back prompt from the single tracker", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/student?preview=live&sessionId=ses-1"]}>
        <Routes>
          <Route path="/student" element={<StudentPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(trackerInstances).toHaveLength(1));
    trackerInstances[0].options.onEventProduced({
      event_type: "PAGE_VISIBLE",
      payload: { duration_ms: 21000 },
    });

    expect(
      await screen.findByText(/You were away for 21 seconds/i),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Dismiss/i }));
    expect(screen.queryByText(/You were away/i)).not.toBeInTheDocument();
  });
});
