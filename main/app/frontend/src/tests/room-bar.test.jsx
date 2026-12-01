import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import RoomBar from "../components/teacher/room-bar.jsx";

function renderRoomBar(overrides = {}) {
  return render(
    <RoomBar
      sessionId="ses-1"
      connected
      classContextMode="class"
      onToggleClassContext={vi.fn()}
      strictMode={false}
      onToggleStrictMode={vi.fn()}
      simulateClassroom={false}
      onToggleSimulate={vi.fn()}
      simulateAvailable={false}
      livenessLoading={false}
      onCheckEngagement={vi.fn()}
      onOpenAssessment={vi.fn()}
      onEndSession={vi.fn()}
      {...overrides}
    />,
  );
}

function setClipboard(value) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

describe("teacher room bar", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    setClipboard(undefined);
  });

  it("copies the student invite link and confirms", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    renderRoomBar();

    fireEvent.click(screen.getByRole("button", { name: /Copy invite link/i }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/student?sessionId=ses-1`,
      ),
    );
    expect(screen.getByRole("button", { name: /^Copied$/i })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Invite link copied");
  });

  it("shows a non-blocking failure when the clipboard rejects", async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("denied")) });
    renderRoomBar();

    fireEvent.click(screen.getByRole("button", { name: /Copy invite link/i }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Copy failed$/i })).toBeInTheDocument(),
    );
    expect(screen.getByRole("status")).toHaveTextContent("Could not copy invite link");
  });

  it("shows the same failure when the clipboard API is unavailable", async () => {
    setClipboard(undefined);
    renderRoomBar();

    fireEvent.click(screen.getByRole("button", { name: /Copy invite link/i }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Copy failed$/i })).toBeInTheDocument(),
    );
  });
});
