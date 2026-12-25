import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VAP_THRESHOLDS,
  RollingFeatureBuffer,
  decideFromProbs,
  semanticTranscriptFusion,
  type VapPredictor,
  type VapPredictorFrame,
  type VapProbs,
} from "./vap-policy.js";
import { StubVapPredictor, VapInteractionPolicy } from "./index.js";

const TURN = "ctx-1";
const SILENT: VapProbs = { pShift: 0, pBackchannel: 0, pHold: 0 };
const { shift, take, backchannel, hold } = DEFAULT_VAP_THRESHOLDS;

function audioFrame(audio = new Int16Array(320)) {
  return { kind: "audio_frame" as const, contextId: TURN, timestampMs: Date.now(), audio, sampleRateHz: 16_000 };
}

const flushInference = () => new Promise((resolve) => setTimeout(resolve, 0));

type PolicyOptions = ConstructorParameters<typeof VapInteractionPolicy>[0];

async function openStubbed(probs: Partial<VapProbs>, options: Partial<PolicyOptions> = {}) {
  const predictor = new StubVapPredictor();
  predictor.setFallback({ ...SILENT, ...probs });
  const policy = new VapInteractionPolicy({ predictor, ...options });
  await policy.initialize();
  return { predictor, policy };
}

describe("decideFromProbs", () => {
  const idle = { ttsActive: false, ttsContextId: "", delegateInFlight: false };

  it.each([
    {
      path: "interrupt",
      probs: { pShift: shift + 0.1 },
      state: { ttsActive: true, ttsContextId: "tts-1" },
      decision: { kind: "interrupt", interruptedContextId: "tts-1" },
    },
    {
      path: "backchannel",
      probs: { pBackchannel: backchannel + 0.1 },
      state: { delegateInFlight: true },
      decision: { kind: "backchannel", cue: "mhmm" },
    },
    {
      path: "take_turn",
      probs: { pShift: take + 0.1 },
      state: {},
      decision: { kind: "take_turn", confidence: take + 0.1 },
    },
    { path: "hold", probs: { pHold: hold + 0.1 }, state: {}, decision: { kind: "hold" } },
    {
      path: "keep_listening",
      probs: { pShift: 0.1, pBackchannel: 0.1, pHold: 0.1 },
      state: {},
      decision: { kind: "keep_listening" },
    },
  ])("maps the $path threshold path to the expected InteractionDecision", ({ probs, state, decision }) => {
    expect(decideFromProbs({ ...SILENT, ...probs }, { ...idle, ...state }, DEFAULT_VAP_THRESHOLDS)).toEqual([decision]);
  });
});

describe("VapInteractionPolicy", () => {
  it("does not emit prosody while VAP is dormant", async () => {
    const policy = new VapInteractionPolicy({ predictor: new StubVapPredictor() });
    const sink = vi.fn();
    policy.setAcousticSignalSink(sink);

    expect(() => policy.observe(audioFrame())).not.toThrow();
    await flushInference();
    expect(sink).not.toHaveBeenCalled();
  });

  it("emits prosody only after initialized predictor output", async () => {
    const probs = { pShift: 0.4, pBackchannel: 0.2, pHold: 0.1 };
    const { policy } = await openStubbed(probs);
    const sink = vi.fn();
    policy.setAcousticSignalSink(sink);

    policy.observe(audioFrame());
    await flushInference();

    expect(sink).toHaveBeenCalledWith({
      contextId: TURN,
      timestampMs: expect.any(Number),
      signal: "prosody",
      payload: { channel: "user", ...probs },
    });
    await policy.close();
  });

  it("returns cached decisions synchronously from observe (test:vap-thresholds)", async () => {
    const { policy, predictor } = await openStubbed({});
    predictor.script([{ ...SILENT, pShift: take + 0.2 }]);

    expect(policy.observe(audioFrame())).toEqual([{ kind: "keep_listening" }]);
    await flushInference();
    expect(policy.observe(audioFrame())).toEqual([{ kind: "take_turn", confidence: take + 0.2 }]);
  });

  it("gates interrupt on ttsActive and backchannel on delegateInFlight", async () => {
    const { policy, predictor } = await openStubbed({ pShift: shift + 0.1 });
    const playout = (ttsActive: boolean) =>
      policy.observe({ kind: "playout_tick", contextId: "tts-ctx", timestampMs: Date.now(), ttsActive });
    const delegate = (delegateInFlight: boolean) =>
      policy.observe({ kind: "delegate_state", contextId: TURN, timestampMs: Date.now(), delegateInFlight });

    policy.observe(audioFrame());
    await flushInference();
    expect(policy.observe(audioFrame())).toEqual([{ kind: "take_turn", confidence: shift + 0.1 }]);

    playout(true);
    expect(policy.observe(audioFrame())).toEqual([{ kind: "interrupt", interruptedContextId: "tts-ctx" }]);

    playout(false);
    predictor.setFallback({ ...SILENT, pBackchannel: backchannel + 0.1 });
    policy.observe(audioFrame());
    await flushInference();

    delegate(false);
    expect(policy.observe(audioFrame())).toEqual([{ kind: "keep_listening" }]);
    delegate(true);
    expect(policy.observe(audioFrame())).toEqual([{ kind: "backchannel", cue: "mhmm" }]);
  });

  it("serializes stable user and assistant frames and resets predictor state", async () => {
    const pushed: VapPredictorFrame[] = [];
    const reset = vi.fn();
    const predictor: VapPredictor = {
      async initialize() {},
      async push(frame) {
        pushed.push(frame);
        return SILENT;
      },
      reset,
      async close() {},
    };
    const policy = new VapInteractionPolicy({ predictor });
    await policy.initialize();
    const userAudio = new Int16Array([1, 2]);
    const assistantAudio = new Int16Array([3, 4]);

    policy.observe(audioFrame(userAudio));
    policy.observe({
      kind: "playout_tick",
      contextId: TURN,
      timestampMs: 2,
      ttsActive: true,
      audio: assistantAudio,
      sampleRateHz: 24_000,
    });
    userAudio[0] = 99;
    assistantAudio[0] = 99;
    await flushInference();

    expect(pushed.map(({ channel, audio, sampleRateHz }) => ({ channel, audio: [...audio], sampleRateHz }))).toEqual([
      { channel: "user", audio: [1, 2], sampleRateHz: 16_000 },
      { channel: "assistant", audio: [3, 4], sampleRateHz: 24_000 },
    ]);

    policy.reset(TURN);
    expect(reset.mock.calls).toEqual([[TURN]]);
  });

  it("does not run queued frames across reset and drains inference before close", async () => {
    let releaseFirst!: () => void;
    const firstPush = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const pushed: number[] = [];
    let closed = false;
    const predictor: VapPredictor = {
      async initialize() {},
      async push(frame) {
        pushed.push(frame.audio[0] ?? 0);
        if (pushed.length === 1) await firstPush;
        return SILENT;
      },
      reset() {},
      async close() {
        closed = true;
      },
    };
    const policy = new VapInteractionPolicy({ predictor });
    await policy.initialize();

    policy.observe(audioFrame(new Int16Array([1])));
    policy.observe(audioFrame(new Int16Array([2])));
    await flushInference();
    policy.reset(TURN);
    const closing = policy.close();

    expect(closed).toBe(false);
    releaseFirst();
    await closing;
    expect(pushed).toEqual([1]);
    expect(closed).toBe(true);
  });

  it("can fuse per-context transcript evidence into cached VAP probabilities", async () => {
    const { policy } = await openStubbed({ pShift: 0.8 }, { fuseTranscript: semanticTranscriptFusion });
    policy.observe(audioFrame());
    await flushInference();

    policy.observe({ kind: "stt_partial", contextId: TURN, timestampMs: 1, text: "I need to" });
    expect(policy.observe(audioFrame())).toEqual([{ kind: "keep_listening" }]);

    policy.observe({ kind: "stt_final", contextId: TURN, timestampMs: 2, text: "That is everything." });
    expect(policy.observe(audioFrame())).toEqual([{ kind: "take_turn", confidence: 0.9 }]);

    policy.reset(TURN);
    expect(policy.observe(audioFrame())).toEqual([{ kind: "keep_listening" }]);
  });

  it("observe audio_frame p99 stays <= 5ms on the sync path (test:vap-latency-bench)", async () => {
    const { policy } = await openStubbed({ pShift: take + 0.2 });
    const frame = new Int16Array(320);
    const samples = 1000;
    const durations: number[] = [];
    for (let i = 0; i < samples; i += 1) {
      const start = performance.now();
      policy.observe(audioFrame(frame));
      durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    expect(durations[Math.floor(samples * 0.99) - 1]).toBeLessThanOrEqual(5);
  });
});

describe("RollingFeatureBuffer", () => {
  it("keeps chronological samples after wrap and returns stable snapshots", () => {
    const normalized = (...samples: number[]) => samples.map((sample) => sample / 32_768);
    const buffer = new RollingFeatureBuffer(4);
    buffer.append(new Int16Array([3_276, 6_553, 9_830]));
    const first = buffer.snapshot();
    buffer.append(new Int16Array([13_107, 16_384]));

    expect([...first]).toEqual(normalized(3_276, 6_553, 9_830));
    expect([...buffer.snapshot()]).toEqual(normalized(6_553, 9_830, 13_107, 16_384));
  });
});
