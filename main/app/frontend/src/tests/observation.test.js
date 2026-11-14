import { afterEach, describe, expect, it, vi } from "vitest";

import { ObservationAdapter } from "../observation/observation-adapter.js";
import { BrowserVisibilityTracker } from "../observation/browser-visibility-tracker.js";
import {
  evaluateLighting,
  evaluateSharpness,
  calculateHeadPoseEuler,
  calculateEAR,
} from "../observation/vision-metrics.js";

function canvasMock(width = 128, height = 96, pixels = () => [128, 128, 128, 255]) {
  const ctx = {
    getImageData: vi.fn((_x, _y, w, h) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        const [r, g, b, a] = pixels(i, w, h);
        data[i * 4] = r;
        data[i * 4 + 1] = g;
        data[i * 4 + 2] = b;
        data[i * 4 + 3] = a;
      }
      return { data };
    }),
  };
  return { canvas: { width, height }, ctx };
}

describe("vision metrics", () => {
  it("rejects missing canvases and contexts", () => {
    expect(evaluateLighting(null, null)).toEqual({
      brightnessScore: 0.0,
      meanLuminance: 0,
      isLightingSufficient: false,
    });
    expect(evaluateSharpness(null, null)).toEqual({ sharpnessScore: 0.0, isSharp: false });
    expect(evaluateLighting({ width: 0, height: 0 }, {})).toMatchObject({ meanLuminance: 0 });
  });

  it("scores natural, dark and blown-out lighting", () => {
    const natural = canvasMock(128, 96, () => [128, 128, 128, 255]);
    expect(evaluateLighting(natural.canvas, natural.ctx)).toMatchObject({
      meanLuminance: 128,
      isLightingSufficient: true,
      brightnessScore: 1,
    });

    const dark = canvasMock(16, 16, () => [5, 5, 5, 255]);
    expect(evaluateLighting(dark.canvas, dark.ctx).brightnessScore).toBeLessThan(0.2);

    const bright = canvasMock(16, 16, () => [255, 255, 255, 255]);
    expect(evaluateLighting(bright.canvas, bright.ctx).brightnessScore).toBeLessThan(0.2);
  });

  it("falls back when getImageData throws", () => {
    const ctx = {
      getImageData: () => {
        throw new Error("tainted");
      },
    };
    expect(evaluateLighting({ width: 10, height: 10 }, ctx)).toEqual({
      brightnessScore: 0.8,
      meanLuminance: 120,
      isLightingSufficient: true,
    });
    expect(evaluateSharpness({ width: 10, height: 10 }, ctx)).toEqual({
      sharpnessScore: 0.85,
      isSharp: true,
    });
  });

  it("detects sharp vs flat frames", () => {
    const flat = canvasMock(64, 48, () => [120, 120, 120, 255]);
    expect(evaluateSharpness(flat.canvas, flat.ctx).isSharp).toBe(false);

    const edges = canvasMock(64, 48, (i, w) => (i % w < w / 2 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    expect(evaluateSharpness(edges.canvas, edges.ctx).isSharp).toBe(true);
  });

  it("computes neutral and turned head poses", () => {
    const neutral = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
    neutral[1] = { x: 0.5, y: 0.5, z: 2 };
    neutral[234] = { x: 0.5, y: 0.5, z: -2 };
    neutral[33] = { x: 0.3, y: 0.5, z: 0 };
    neutral[263] = { x: 0.7, y: 0.5, z: 0 };
    neutral[152] = { x: 0.5, y: 0.8, z: 0 };
    neutral[10] = { x: 0.5, y: 0.2, z: 0 };
    const pose = calculateHeadPoseEuler(neutral);
    expect(Number.isFinite(pose.yawDeg)).toBe(true);
    expect(Number.isFinite(pose.pitchDeg)).toBe(true);
    expect(Number.isFinite(pose.rollDeg)).toBe(true);
    expect(pose.poseConfidence).toBeGreaterThan(0);
  });

  it("returns a safe pose for missing landmarks", () => {
    const pose = calculateHeadPoseEuler([]);
    expect(pose).toMatchObject({ yawDeg: 0, pitchDeg: 0, rollDeg: 0, poseConfidence: 0 });
  });

  it("calculates eye aspect ratio", () => {
    const landmarks = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
    // Right eye open
    landmarks[159] = { x: 0.5, y: 0.48 };
    landmarks[145] = { x: 0.5, y: 0.52 };
    landmarks[33] = { x: 0.45, y: 0.5 };
    landmarks[133] = { x: 0.55, y: 0.5 };
    landmarks[386] = { x: 0.7, y: 0.48 };
    landmarks[374] = { x: 0.7, y: 0.52 };
    landmarks[263] = { x: 0.75, y: 0.5 };
    landmarks[362] = { x: 0.65, y: 0.5 };
    const ear = calculateEAR(landmarks);
    expect(ear).toBeGreaterThan(0);
    expect(Number.isFinite(ear)).toBe(true);
    expect(calculateEAR([])).toBe(0.3);
  });
});

describe("observation adapter", () => {
  afterEach(() => vi.useRealTimers());

  it("emits a camera-unavailable sample when no metrics exist", () => {
    const onSampleProduced = vi.fn();
    const adapter = new ObservationAdapter({
      sessionId: "ses-1",
      participantId: "u1",
      onSampleProduced,
    });
    adapter.sample();
    const envelope = onSampleProduced.mock.calls[0][0];
    expect(envelope).toMatchObject({
      event_type: "OBSERVATION_SAMPLE",
      session_id: "ses-1",
      participant_id: "u1",
      actor_role: "participant",
      source: "camera",
      is_demo: false,
    });
    expect(envelope.payload).toMatchObject({
      usable: false,
      camera_active: false,
      cue_away: false,
      technical_reasons: ["CAMERA_UNAVAILABLE"],
    });
  });

  it("marks usable attentive samples and away orientation cues", () => {
    const samples = [];
    const adapter = new ObservationAdapter({
      sessionId: "s",
      participantId: "p",
      isDemo: true,
      onSampleProduced: (e) => samples.push(e),
    });
    adapter.updateMetrics({
      cameraActive: true,
      faceCount: 1,
      qualityScore: 0.9,
      poseConfidence: 0.9,
      yawDeg: 1,
      pitchDeg: 1,
      rollDeg: 0,
    });
    adapter.sample();
    expect(samples[0].payload).toMatchObject({ usable: true, cue_away: false });
    expect(samples[0].is_demo).toBe(true);

    adapter.updateMetrics({
      cameraActive: true,
      faceCount: 1,
      qualityScore: 0.9,
      poseConfidence: 0.9,
      yawDeg: 40,
      pitchDeg: 0,
      rollDeg: 0,
    });
    adapter.sample();
    expect(samples[1].payload).toMatchObject({
      usable: true,
      orientation_away: true,
      cue_away: true,
      attention_reasons: ["ORIENTATION_AWAY"],
    });
  });

  it("disqualifies multiple faces, poor quality and low confidence", () => {
    const samples = [];
    const adapter = new ObservationAdapter({
      sessionId: "s",
      participantId: "p",
      onSampleProduced: (e) => samples.push(e),
    });
    adapter.updateMetrics({
      cameraActive: true,
      faceCount: 2,
      qualityScore: 0.5,
      poseConfidence: 1,
      yawDeg: 40,
      pitchDeg: 40,
    });
    adapter.sample();
    expect(samples[0].payload.usable).toBe(false);
    expect(samples[0].payload.technical_reasons).toEqual(
      expect.arrayContaining(["MULTIPLE_FACES_DETECTED", "IMAGE_QUALITY_INSUFFICIENT"]),
    );
    // Disqualified segments must never expose a cue
    expect(samples[0].payload.cue_away).toBe(false);

    adapter.updateMetrics({
      cameraActive: true,
      faceCount: 0,
      qualityScore: 0.9,
      poseConfidence: 0.2,
      yawDeg: null,
      pitchDeg: null,
      rollDeg: null,
      isPageHidden: true,
    });
    adapter.sample();
    expect(samples[1].payload.technical_reasons).toEqual(
      expect.arrayContaining(["NO_FACE_DETECTED", "LOW_CONFIDENCE"]),
    );
    expect(samples[1].payload.yaw_deg).toBeNull();
  });

  it("never cues away while the page is hidden", () => {
    const samples = [];
    const adapter = new ObservationAdapter({
      sessionId: "s",
      participantId: "p",
      onSampleProduced: (e) => samples.push(e),
    });
    adapter.updateMetrics({
      cameraActive: true,
      faceCount: 1,
      qualityScore: 1,
      poseConfidence: 1,
      yawDeg: 40,
      isPageHidden: true,
    });
    adapter.sample();
    expect(samples[0].payload.cue_away).toBe(false);
  });

  it("starts and stops its heartbeat without duplicate timers", () => {
    vi.useFakeTimers();
    const onSampleProduced = vi.fn();
    const adapter = new ObservationAdapter({
      sessionId: "s",
      participantId: "p",
      isDemo: true,
      onSampleProduced,
    });
    adapter.start();
    adapter.start();
    vi.advanceTimersByTime(3000);
    expect(onSampleProduced).toHaveBeenCalledTimes(3);
    adapter.stop();
    vi.advanceTimersByTime(3000);
    expect(onSampleProduced).toHaveBeenCalledTimes(3);
    adapter.stop();
  });

  it("works without a callback", () => {
    const adapter = new ObservationAdapter({ sessionId: "s", participantId: "p" });
    expect(() => adapter.sample()).not.toThrow();
  });
});

describe("browser visibility tracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTracker(overrides = {}) {
    const events = [];
    const tracker = new BrowserVisibilityTracker({
      sessionId: "s1",
      participantId: "u1",
      onEventProduced: (e) => events.push(e),
      ...overrides,
    });
    return { tracker, events };
  }

  it("emits hidden and visible intervals with destination_known false", () => {
    const { tracker, events } = makeTracker();
    const state = { hidden: true };
    Object.defineProperty(document, "hidden", { configurable: true, get: () => state.hidden });

    tracker.handleVisibilityChange();
    expect(events[0]).toMatchObject({
      event_type: "PAGE_HIDDEN",
      source: "browser",
      payload: { visibility_state: "HIDDEN", destination_known: false },
    });

    state.hidden = false;
    tracker.handleVisibilityChange();
    expect(events[1].event_type).toBe("PAGE_VISIBLE");
    expect(events[1].payload).toMatchObject({
      visibility_state: "VISIBLE",
      destination_known: false,
      declared_resource_opened_recently: false,
    });
  });

  it("correlates a recent declared resource click", () => {
    const { tracker, events } = makeTracker();
    const state = { hidden: true };
    Object.defineProperty(document, "hidden", { configurable: true, get: () => state.hidden });
    tracker.recordExternalResourceClick("res-9");
    tracker.handleVisibilityChange();
    state.hidden = false;
    tracker.handleVisibilityChange();
    expect(events[1].payload).toMatchObject({
      declared_resource_opened_recently: true,
      associated_declared_resource_id: "res-9",
    });
  });

  it("emits blur, focus and fullscreen events", () => {
    const { tracker, events } = makeTracker();
    tracker.handleBlur();
    tracker.handleFocus();
    expect(events.map((e) => e.event_type)).toEqual(["WINDOW_BLURRED", "WINDOW_FOCUSED"]);
    expect(events[1].payload.duration_ms).toBeGreaterThanOrEqual(0);

    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: {} });
    tracker.handleFullscreenChange();
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
    tracker.handleFullscreenChange();
    expect(events.map((e) => e.event_type)).toEqual([
      "WINDOW_BLURRED",
      "WINDOW_FOCUSED",
      "FULLSCREEN_ENTERED",
      "FULLSCREEN_EXITED",
    ]);
  });

  it("suppresses everything under NO_ANALYTICS", () => {
    const { tracker, events } = makeTracker({ policyId: "NO_ANALYTICS" });
    tracker.start();
    tracker.handleVisibilityChange();
    tracker.handleBlur();
    tracker.handleFocus();
    tracker.handleFullscreenChange();
    expect(events).toEqual([]);
    expect(tracker.isListening).toBe(false);
  });

  it("attaches and detaches listeners exactly once", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const { tracker } = makeTracker();
    tracker.start();
    tracker.start();
    expect(addSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    tracker.stop();
    tracker.stop();
    expect(removeSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it("works without a callback", () => {
    const tracker = new BrowserVisibilityTracker({ sessionId: "s", participantId: "p" });
    expect(() => tracker.handleBlur()).not.toThrow();
  });
});
