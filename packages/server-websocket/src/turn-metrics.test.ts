import { describe, expect, it, vi } from "vitest";
import { Route, VoiceAgentSession, type ConversationMetricPacket, type VoicePacket } from "@kuralle-syrinx/core";
import {
  buildBrowserMetricsMessage,
  TurnMetricsTracker,
  type BrowserMetricsMessage,
  type TurnLatencyEvent,
  type TurnTimestampState,
} from "./turn-metrics.js";
import { waitForCondition } from "./test-helpers.js";

function emptyMarks(): Omit<TurnTimestampState, "turnLatency"> {
  return {
    speechEndMs: 0,
    sttFinalMs: 0,
    eosMs: 0,
    vadStopHangoverMs: 0,
    textReadyMs: 0,
    firstAudioByteMs: 0,
    firstAudioPlayedMs: 0,
    lastAudioPlayedMs: 0,
  };
}

function fullTurnLatency(overrides: Partial<TurnLatencyEvent> = {}): TurnLatencyEvent {
  return {
    tsMs: 1900,
    turnId: "turn-a",
    ttfaMs: 900,
    anchor: "speech_end",
    unattributedMs: 0,
    eouDelayMs: undefined,
    llmTtftMs: 300,
    textAggregationMs: undefined,
    ttsTtfbMs: 200,
    queuedMs: undefined,
    llmCallCount: undefined,
    fillerUsed: false,
    backchannelUsed: false,
    ...overrides,
  };
}

describe("buildBrowserMetricsMessage", () => {
  it("returns undefined when the session never measured a voice TTFA for this turn", () => {
    const message = buildBrowserMetricsMessage("turn-none", { ...emptyMarks() });
    expect(message).toBeUndefined();
  });

  it("copies the session's turn_latency verbatim and layers transport-only marks on top", () => {
    const message = buildBrowserMetricsMessage("turn-a", {
      ...emptyMarks(),
      speechEndMs: 1000,
      textReadyMs: 1500,
      firstAudioByteMs: 1700,
      firstAudioPlayedMs: 1900,
      lastAudioPlayedMs: 2500,
      turnLatency: fullTurnLatency(),
    });

    expect(message).toEqual({
      type: "metrics",
      turnId: "turn-a",
      correlationId: "turn-a",
      ttfaMs: 900,
      anchor: "speech_end",
      unattributedMs: 0,
      llmTtftMs: 300,
      ttsTtfbMs: 200,
      fillerUsed: false,
      backchannelUsed: false,
      speechEndMs: 1000,
      textReadyMs: 1500,
      firstAudioByteMs: 1700,
      firstAudioPlayedMs: 1900,
      lastAudioPlayedMs: 2500,
      ttfaPlayedMs: 900,
    });
  });

  it("omits optional turn_latency fields the session didn't report, instead of filling zeros", () => {
    const message = buildBrowserMetricsMessage("turn-sparse", {
      ...emptyMarks(),
      turnLatency: fullTurnLatency({ llmTtftMs: undefined, ttsTtfbMs: undefined, queuedMs: undefined }),
    });
    expect(message).not.toHaveProperty("llmTtftMs");
    expect(message).not.toHaveProperty("ttsTtfbMs");
    expect(message).not.toHaveProperty("queuedMs");
    expect(message).not.toHaveProperty("speechEndMs");
    expect(message).not.toHaveProperty("ttfaPlayedMs");
  });

  it("derives the message from the stored turn_latency, not by recomputing from marks (rule 6 sabotage)", () => {
    const message = buildBrowserMetricsMessage("turn-derived", {
      ...emptyMarks(),
      speechEndMs: 1000,
      firstAudioByteMs: 3000,
      firstAudioPlayedMs: 3000,
      turnLatency: fullTurnLatency({ ttfaMs: 1500, unattributedMs: 1500, llmTtftMs: undefined, ttsTtfbMs: undefined }),
    });
    expect(message?.ttfaMs).toBe(1500);
    expect(message?.ttfaMs).not.toBe(2000);
  });

  describe("eouBudgetMs — still computed from transport marks (turn_latency has no sub-breakdown)", () => {
    it("sums hangover, stt-final, and endpoint delays", () => {
      const message = buildBrowserMetricsMessage("turn-eou-unit", {
        ...emptyMarks(),
        speechEndMs: 1000,
        sttFinalMs: 1250,
        eosMs: 1300,
        vadStopHangoverMs: 80,
        turnLatency: fullTurnLatency({ llmTtftMs: undefined, ttsTtfbMs: undefined }),
      });

      expect(message?.eouBudgetMs).toEqual({
        vadStopHangoverMs: 80,
        sttFinalDelayMs: 250,
        endpointDelayMs: 50,
        totalMs: 380,
      });
    });

    it("is omitted when no budget component was measured", () => {
      const message = buildBrowserMetricsMessage("turn-no-eou", {
        ...emptyMarks(),
        turnLatency: fullTurnLatency({ llmTtftMs: undefined, ttsTtfbMs: undefined }),
      });
      expect(message).not.toHaveProperty("eouBudgetMs");
    });
  });

  describe("ttfaPlayedMs — anchor to first audio PLAYED", () => {
    it("anchors on speechEndMs when anchor is speech_end", () => {
      const message = buildBrowserMetricsMessage("turn-anchor-speech", {
        ...emptyMarks(),
        speechEndMs: 1000,
        firstAudioPlayedMs: 1800,
        turnLatency: fullTurnLatency({ anchor: "speech_end", llmTtftMs: undefined, ttsTtfbMs: undefined }),
      });
      expect(message?.ttfaPlayedMs).toBe(800);
    });

    it("anchors on eosMs when anchor is eos", () => {
      const message = buildBrowserMetricsMessage("turn-anchor-eos", {
        ...emptyMarks(),
        eosMs: 1200,
        firstAudioPlayedMs: 1800,
        turnLatency: fullTurnLatency({ anchor: "eos", llmTtftMs: undefined, ttsTtfbMs: undefined }),
      });
      expect(message?.ttfaPlayedMs).toBe(600);
    });

    it("is omitted when playout was never reported", () => {
      const message = buildBrowserMetricsMessage("turn-no-playout", {
        ...emptyMarks(),
        speechEndMs: 1000,
        turnLatency: fullTurnLatency({ llmTtftMs: undefined, ttsTtfbMs: undefined }),
      });
      expect(message).not.toHaveProperty("ttfaPlayedMs");
    });
  });
});

describe("TurnMetricsTracker", () => {
  describe("finalizeOnTtsEnd — the edge floor", () => {
    const driveTurnToTtsEnd = (session: VoiceAgentSession, contextId: string): void => {
      session.bus.push(Route.Main, { kind: "vad.speech_ended", contextId, timestampMs: 500 });
      session.bus.push(Route.Main, {
        kind: "stt.result", contextId, timestampMs: 700, text: "hello", confidence: 0.99,
      });
      session.bus.push(Route.Main, { kind: "llm.delta", contextId, timestampMs: 900, text: "hi" });
      session.bus.push(Route.Media, {
        kind: "tts.audio", contextId, timestampMs: 1100, audio: new Uint8Array(640), sampleRateHz: 16000,
      });
    };

    it("does not pre-empt a client that reports playout, keeping the played marks", async () => {
      const session = new VoiceAgentSession({ plugins: {} });
      const emitted: BrowserMetricsMessage[] = [];
      const tracker = new TurnMetricsTracker(
        session, (m) => emitted.push(m), undefined, { finalizeOnTtsEnd: true },
      );
      tracker.wire([]);
      void session.start();

      driveTurnToTtsEnd(session, "reporting");
      session.bus.push(Route.Main, {
        kind: "tts.playout_progress", contextId: "reporting", timestampMs: 1200,
        playedOutMs: 40, complete: false,
      });
      session.bus.push(Route.Main, { kind: "tts.end", contextId: "reporting", timestampMs: 1300 });
      await new Promise((r) => setTimeout(r, 50));
      expect(emitted, "tts.end must not finalize a reporting client").toHaveLength(0);

      session.bus.push(Route.Main, {
        kind: "tts.playout_progress", contextId: "reporting", timestampMs: 4000,
        playedOutMs: 2800, complete: true,
      });
      await waitForCondition(() => emitted.length === 1);
      const message = emitted[0];
      expect(message?.firstAudioPlayedMs).toBe(1200);
      expect(message?.lastAudioPlayedMs).toBe(4000);
      expect(message?.ttfaPlayedMs).toBe(700);

      await session.close();
    });

    it("floors on tts.end for a client that never reports playout", async () => {
      const session = new VoiceAgentSession({ plugins: {} });
      const emitted: BrowserMetricsMessage[] = [];
      const tracker = new TurnMetricsTracker(
        session, (m) => emitted.push(m), undefined, { finalizeOnTtsEnd: true },
      );
      tracker.wire([]);
      void session.start();

      driveTurnToTtsEnd(session, "silent");
      session.bus.push(Route.Main, { kind: "tts.end", contextId: "silent", timestampMs: 1300 });
      await waitForCondition(() => emitted.length === 1);

      const message = emitted[0];
      expect(message?.ttfaMs).toBeGreaterThan(0);
      expect(message?.firstAudioByteMs).toBe(1100);
      expect(message?.firstAudioPlayedMs).toBeUndefined();
      expect(message?.lastAudioPlayedMs).toBeUndefined();

      await session.close();
    });

    it("leaves the Node path alone — no floor unless opted in", async () => {
      const session = new VoiceAgentSession({ plugins: {} });
      const emitted: BrowserMetricsMessage[] = [];
      const tracker = new TurnMetricsTracker(session, (m) => emitted.push(m));
      tracker.wire([]);
      void session.start();

      driveTurnToTtsEnd(session, "node");
      session.bus.push(Route.Main, { kind: "tts.end", contextId: "node", timestampMs: 1300 });
      await new Promise((r) => setTimeout(r, 50));
      expect(emitted, "default must not finalize on tts.end").toHaveLength(0);

      await session.close();
    });
  });

  it("keeps correlation id stable for the turn context", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const emitted: BrowserMetricsMessage[] = [];
    const tracker = new TurnMetricsTracker(session, (message) => emitted.push(message));
    const disposers: Array<() => void> = [];
    tracker.wire(disposers);
    void session.start();

    session.bus.push(Route.Main, {
      kind: "vad.speech_ended",
      contextId: "turn-correlation",
      timestampMs: 500,
    });
    session.bus.push(Route.Main, {
      kind: "stt.result",
      contextId: "turn-correlation",
      timestampMs: 700,
      text: "hello",
      confidence: 0.99,
    });
    session.bus.push(Route.Main, {
      kind: "llm.delta",
      contextId: "turn-correlation",
      timestampMs: 900,
      text: "hi there.",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "turn-correlation",
      timestampMs: 1100,
      audio: new Uint8Array(640),
      sampleRateHz: 16000,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_started",
      contextId: "turn-correlation",
      timestampMs: 1100,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress",
      contextId: "turn-correlation",
      timestampMs: 1300,
      playedOutMs: 200,
      complete: false,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress",
      contextId: "turn-correlation",
      timestampMs: 1800,
      playedOutMs: 120,
      complete: true,
    });

    await waitForCondition(() => emitted.length === 1);
    expect(emitted[0]).toMatchObject({
      type: "metrics",
      turnId: "turn-correlation",
      correlationId: "turn-correlation",
      llmTtftMs: 400,
      ttsTtfbMs: 200,
    });

    for (const dispose of disposers) dispose();
    await session.close();
  });

  it("records firstAudioPlayedMs from playout_started, not throttled progress", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const emitted: BrowserMetricsMessage[] = [];
    const tracker = new TurnMetricsTracker(session, (message) => emitted.push(message));
    const disposers: Array<() => void> = [];
    tracker.wire(disposers);
    void session.start();

    session.bus.push(Route.Main, {
      kind: "vad.speech_ended",
      contextId: "turn-throttle",
      timestampMs: 1000,
    });
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "turn-throttle",
      timestampMs: 1050,
      audio: new Uint8Array(640),
      sampleRateHz: 16000,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_started",
      contextId: "turn-throttle",
      timestampMs: 1100,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress",
      contextId: "turn-throttle",
      timestampMs: 1300,
      playedOutMs: 200,
      complete: true,
    });

    await waitForCondition(() => emitted.length === 1);
    expect(emitted[0]).toMatchObject({
      firstAudioPlayedMs: 1100,
      ttfaPlayedMs: 100,
    });

    for (const dispose of disposers) dispose();
    await session.close();
  });

  it("emits metrics once when playout completes for a wired browser session", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const emitted: BrowserMetricsMessage[] = [];
    const tracker = new TurnMetricsTracker(session, (message) => emitted.push(message));
    const disposers: Array<() => void> = [];
    tracker.wire(disposers);
    void session.start();

    session.bus.push(Route.Main, {
      kind: "vad.speech_ended",
      contextId: "turn-live",
      timestampMs: 10_000,
    });
    session.bus.push(Route.Main, {
      kind: "stt.result",
      contextId: "turn-live",
      timestampMs: 10_200,
      text: "hello",
      confidence: 0.99,
    });
    session.bus.push(Route.Main, {
      kind: "llm.delta",
      contextId: "turn-live",
      timestampMs: 10_450,
      text: "hi there.",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "turn-live",
      timestampMs: 10_600,
      audio: new Uint8Array(640),
      sampleRateHz: 16000,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_started",
      contextId: "turn-live",
      timestampMs: 10_600,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress",
      contextId: "turn-live",
      timestampMs: 10_800,
      playedOutMs: 200,
      complete: false,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress",
      contextId: "turn-live",
      timestampMs: 11_000,
      playedOutMs: 120,
      complete: true,
    });

    await waitForCondition(() => emitted.length === 1);
    expect(emitted[0]).toMatchObject({
      type: "metrics",
      turnId: "turn-live",
      correlationId: "turn-live",
      llmTtftMs: 450,
      ttsTtfbMs: 150,
    });

    for (const dispose of disposers) dispose();
    await session.close();
  });

  it("drops partial turn state on interrupt without emitting metrics", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const emit = vi.fn();
    const tracker = new TurnMetricsTracker(session, emit);
    tracker.wire([]);
    void session.start();

    session.bus.push(Route.Main, {
      kind: "vad.speech_ended",
      contextId: "turn-interrupted",
      timestampMs: 1000,
    });
    session.bus.push(Route.Critical, {
      kind: "interrupt.tts",
      contextId: "turn-interrupted",
      timestampMs: 1100,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress",
      contextId: "turn-interrupted",
      timestampMs: 1200,
      playedOutMs: 20,
      complete: true,
    });

    await waitForCondition(() => emit.mock.calls.length === 0, 200);
    expect(emit).not.toHaveBeenCalled();

    await session.close();
  });

  it("records metrics.unmeasured_turn instead of a zero-filled row when the session never measured a voice TTFA", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const emit = vi.fn();
    const unmeasured: unknown[] = [];
    const tracker = new TurnMetricsTracker(session, emit);
    const disposers: Array<() => void> = [];
    disposers.push(
      session.bus.on("metric.conversation", (pkt) => {
        const metric = pkt as ConversationMetricPacket;
        if (metric.name === "metrics.unmeasured_turn") unmeasured.push(metric);
      }),
    );
    tracker.wire(disposers);
    void session.start();

    session.bus.push(Route.Main, { kind: "llm.delta", contextId: "text-turn", timestampMs: 1000, text: "hi there." });
    session.bus.push(Route.Media, {
      kind: "tts.audio", contextId: "text-turn", timestampMs: 1350, audio: new Uint8Array(640), sampleRateHz: 16000,
    });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress", contextId: "text-turn", timestampMs: 1500, playedOutMs: 100, complete: true,
    });

    await waitForCondition(() => unmeasured.length === 1);
    expect(emit).not.toHaveBeenCalled();
    expect(unmeasured[0]).toMatchObject({ contextId: "text-turn" });

    for (const dispose of disposers) dispose();
    await session.close();
  });
});

describe("turn metrics — endpointing decision", () => {
  it("emits the owner/reason when the turn state carries them", () => {
    const message = buildBrowserMetricsMessage("turn-dec", {
      ...emptyMarks(),
      endpointingOwner: "smart_turn",
      endpointingReason: "end_of_speech",
      turnLatency: fullTurnLatency({ llmTtftMs: undefined, ttsTtfbMs: undefined }),
    });
    expect(message?.endpointingOwner).toBe("smart_turn");
    expect(message?.endpointingReason).toBe("end_of_speech");
  });

  it("overrides the reason to force_finalized when the watchdog fired, even if the emitter said end_of_speech", () => {
    const message = buildBrowserMetricsMessage("turn-forced", {
      ...emptyMarks(),
      endpointingOwner: "provider_stt",
      endpointingReason: "end_of_speech",
      forceFinalized: true,
      turnLatency: fullTurnLatency({ llmTtftMs: undefined, ttsTtfbMs: undefined }),
    });
    expect(message?.endpointingOwner).toBe("provider_stt");
    expect(message?.endpointingReason).toBe("force_finalized");
  });

  it("omits the decision when the state has none (absent means absent)", () => {
    const message = buildBrowserMetricsMessage("turn-none", {
      ...emptyMarks(),
      turnLatency: fullTurnLatency({ llmTtftMs: undefined, ttsTtfbMs: undefined }),
    });
    expect(message?.endpointingOwner).toBeUndefined();
    expect(message?.endpointingReason).toBeUndefined();
  });

  it("captures owner from the completing eos and force-finalize from the watchdog metric", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const emitted: BrowserMetricsMessage[] = [];
    const tracker = new TurnMetricsTracker(session, (m) => emitted.push(m));
    const disposers: Array<() => void> = [];
    tracker.wire(disposers);
    void session.start();

    session.bus.push(Route.Main, {
      kind: "eos.turn_complete",
      contextId: "turn-dec",
      timestampMs: 1000,
      text: "hi",
      transcripts: [],
      endpointingOwner: "provider_stt",
      endpointingReason: "end_of_speech",
    });
    session.bus.push(Route.Background, {
      kind: "metric.conversation",
      contextId: "turn-dec",
      timestampMs: 1050,
      name: "stt.force_finalized",
      value: "1",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "turn-dec",
      timestampMs: 1100,
      audio: new Uint8Array(640),
      sampleRateHz: 16000,
    });
    session.bus.push(Route.Main, { kind: "tts.end", contextId: "turn-dec", timestampMs: 1150 });
    session.bus.push(Route.Main, {
      kind: "tts.playout_progress",
      contextId: "turn-dec",
      timestampMs: 2000,
      playedOutMs: 0,
      complete: true,
    });

    await waitForCondition(() => emitted.length === 1);
    expect(emitted[0]!.endpointingOwner).toBe("provider_stt");
    expect(emitted[0]!.endpointingReason).toBe("force_finalized");

    for (const dispose of disposers) dispose();
    await session.close();
  });

  it("measures a native turn from its commit, with no eos packet and no endpointing owner", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const emitted: BrowserMetricsMessage[] = [];
    const tracker = new TurnMetricsTracker(session, (m) => emitted.push(m), undefined, { finalizeOnTtsEnd: true });
    const disposers: Array<() => void> = [];
    tracker.wire(disposers);
    void session.start();
    const contextId = "native-1";
    const ids = { contextId, exchangeId: "x1" };

    session.bus.push(Route.Main, { kind: "vad.speech_ended", contextId, timestampMs: 1000 } as VoicePacket);
    session.bus.push(Route.Main, { kind: "user.turn_committed", ...ids, timestampMs: 1100, turnId: "t1", text: "Fees?" } as VoicePacket);
    session.bus.push(Route.Main, { kind: "assistant.response_started", ...ids, timestampMs: 1150, responseId: "r1" } as VoicePacket);
    await new Promise((resolve) => setTimeout(resolve, 10));
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId,
      timestampMs: 1300,
      audio: new Uint8Array(640),
      sampleRateHz: 16000,
    } as VoicePacket);
    await new Promise((resolve) => setTimeout(resolve, 10));
    session.bus.push(Route.Main, { kind: "tts.end", contextId, timestampMs: 1400 } as VoicePacket);

    await waitForCondition(() => emitted.length === 1);
    expect(emitted[0]).toMatchObject({ turnId: contextId, anchor: "speech_end", ttfaMs: 300, eouDelayMs: 100 });
    expect(emitted[0]!.endpointingOwner).toBeUndefined();

    for (const dispose of disposers) dispose();
    await session.close();
  });
});
