import { beforeEach, describe, expect, it, vi } from "vitest";

const loadFromUri = vi.fn().mockResolvedValue(undefined);
const computeFaceDescriptor = vi.fn();

vi.mock("@vladmandic/face-api", () => ({
  nets: {
    faceRecognitionNet: { loadFromUri: (...a) => loadFromUri("faceRecognitionNet", ...a) },
    faceLandmark68Net: { loadFromUri: (...a) => loadFromUri("faceLandmark68Net", ...a) },
    tinyFaceDetector: { loadFromUri: (...a) => loadFromUri("tinyFaceDetector", ...a) },
  },
  computeFaceDescriptor: (...a) => computeFaceDescriptor(...a),
}));

async function freshEmbedder() {
  vi.resetModules();
  return import("../utils/embedder.js");
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("face embedder", () => {
  it("refuses to embed before the models are loaded", async () => {
    const { getEmbedding } = await freshEmbedder();
    await expect(getEmbedding({})).rejects.toThrow("embedder not loaded");
  });

  it("loads each model once and is idempotent", async () => {
    const { loadEmbedder } = await freshEmbedder();
    await loadEmbedder();
    await loadEmbedder();
    expect(loadFromUri).toHaveBeenCalledTimes(3);
    expect(loadFromUri.mock.calls.map((call) => call[0])).toEqual([
      "faceRecognitionNet",
      "faceLandmark68Net",
      "tinyFaceDetector",
    ]);
  });

  it("normalises a 128-d descriptor to unit length", async () => {
    const { loadEmbedder, getEmbedding } = await freshEmbedder();
    await loadEmbedder();
    const raw = new Float32Array(128);
    raw[0] = 3;
    raw[1] = 4;
    computeFaceDescriptor.mockResolvedValue(raw);

    const embedding = await getEmbedding({});
    expect(embedding).toHaveLength(128);
    expect(embedding[0]).toBeCloseTo(0.6);
    expect(embedding[1]).toBeCloseTo(0.8);
    const norm = Math.sqrt(embedding.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1);
  });

  it("returns null for a missing or malformed descriptor", async () => {
    const { loadEmbedder, getEmbedding } = await freshEmbedder();
    await loadEmbedder();
    computeFaceDescriptor.mockResolvedValue(null);
    expect(await getEmbedding({})).toBeNull();
    computeFaceDescriptor.mockResolvedValue(new Float32Array(64));
    expect(await getEmbedding({})).toBeNull();
  });

  it("keeps a zero vector finite", async () => {
    const { loadEmbedder, getEmbedding } = await freshEmbedder();
    await loadEmbedder();
    computeFaceDescriptor.mockResolvedValue(new Float32Array(128));
    const embedding = await getEmbedding({});
    expect(embedding.every((value) => value === 0)).toBe(true);
  });
});
