import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const useWebSocketMock = vi.hoisted(() => vi.fn());

vi.mock("../hooks/use-websocket.js", () => ({
  default: useWebSocketMock,
}));
vi.mock("../utils/embedder", () => ({
  loadEmbedder: vi.fn().mockResolvedValue({}),
}));
vi.mock("../api/identity", () => ({
  fetchIdentity: vi.fn().mockResolvedValue({ exists: false }),
}));

import EngagementTracker from "../components/engagement-tracker.jsx";
import { ObservationAdapter } from "../observation/observation-adapter.js";
import { BrowserVisibilityTracker } from "../observation/browser-visibility-tracker.js";

describe("engagement tracker telemetry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    sessionStorage.setItem("chronos_camera_optional", "true");
    useWebSocketMock.mockImplementation(() => ({
      connected: true,
      send: () => {},
    }));
    vi.spyOn(ObservationAdapter.prototype, "start").mockImplementation(() => {});
    vi.spyOn(ObservationAdapter.prototype, "stop").mockImplementation(() => {});
    vi.spyOn(BrowserVisibilityTracker.prototype, "start").mockImplementation(() => {});
    vi.spyOn(BrowserVisibilityTracker.prototype, "stop").mockImplementation(() => {});
  });

  it("does not restart the observation adapter when the socket callback changes", () => {
    const { rerender, unmount } = render(
      <EngagementTracker
        sessionId="ses-1"
        userId="u1"
        onNudge={vi.fn()}
        onVisionStatusChange={vi.fn()}
        onStateChange={vi.fn()}
      />,
    );

    expect(ObservationAdapter.prototype.start).toHaveBeenCalledTimes(1);
    expect(BrowserVisibilityTracker.prototype.start).toHaveBeenCalledTimes(1);

    rerender(
      <EngagementTracker
        sessionId="ses-1"
        userId="u1"
        onNudge={vi.fn()}
        onVisionStatusChange={vi.fn()}
        onStateChange={vi.fn()}
      />,
    );

    expect(ObservationAdapter.prototype.start).toHaveBeenCalledTimes(1);
    expect(BrowserVisibilityTracker.prototype.start).toHaveBeenCalledTimes(1);
    expect(ObservationAdapter.prototype.stop).not.toHaveBeenCalled();
    expect(BrowserVisibilityTracker.prototype.stop).not.toHaveBeenCalled();

    unmount();
    expect(ObservationAdapter.prototype.stop).toHaveBeenCalledTimes(1);
    expect(BrowserVisibilityTracker.prototype.stop).toHaveBeenCalledTimes(1);
  });

  it("reports connection changes and hands the single tracker to the page", () => {
    const onConnectionChange = vi.fn();
    const onTrackerReady = vi.fn();
    const { unmount } = render(
      <EngagementTracker
        sessionId="ses-1"
        userId="u1"
        onNudge={vi.fn()}
        onConnectionChange={onConnectionChange}
        onTrackerReady={onTrackerReady}
      />,
    );

    expect(onConnectionChange).toHaveBeenCalledWith(true);
    expect(onTrackerReady).toHaveBeenCalledTimes(1);
    const tracker = onTrackerReady.mock.calls[0][0];
    expect(tracker).toBeInstanceOf(BrowserVisibilityTracker);

    unmount();
    expect(onTrackerReady).toHaveBeenLastCalledWith(null);
  });

  it("raises the return-to-session prompt for long away intervals", () => {
    const onReturnFromAway = vi.fn();
    let tracker = null;
    render(
      <EngagementTracker
        sessionId="ses-1"
        userId="u1"
        onNudge={vi.fn()}
        onTrackerReady={(instance) => {
          tracker = instance;
        }}
        onReturnFromAway={onReturnFromAway}
      />,
    );

    const onEventProduced = tracker.onEventProduced;
    onEventProduced({
      event_type: "PAGE_VISIBLE",
      payload: { duration_ms: 42000 },
    });

    expect(onReturnFromAway).toHaveBeenCalledWith({
      awaySeconds: 42,
      eventType: "PAGE_VISIBLE",
    });

    onEventProduced({
      event_type: "PAGE_VISIBLE",
      payload: { duration_ms: 4000 },
    });
    expect(onReturnFromAway).toHaveBeenCalledTimes(1);
  });
});
