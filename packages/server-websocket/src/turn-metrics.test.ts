import { afterEach, describe, expect, it } from "vitest";
import { Route, VoiceAgentSession, type VoicePacket } from "@kuralle-syrinx/core";
import {
  buildBrowserMetricsMessage,
  TurnMetricsTracker,
  type BrowserMetricsMessage,
  type TurnLatencyEvent,
  type TurnMetricsTrackerOptions,
  type TurnTimestampState,
} from "./turn-metrics.js";
import { sleep, waitForCondition } from "./test-helpers.js";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

const TURN = "turn-a";
const NO_MARKS: TurnTimestampState = {
  speechEndMs: 0,
  sttFinalMs: 0,
  eosMs: 0,
  vadStopHangoverMs: 0,
  textReadyMs: 0,
  firstAudioByteMs: 0,
  firstAudioPlayedMs: 0,
  lastAudioPlayedMs: 0,
};
const SPARSE_LATENCY: TurnLatencyEvent = {
  tsMs: 1900,
  turnId: TURN,
  ttfaMs: 900,
  anchor: "speech_end",
  unattributedMs: 0,
  parts: [],
  eouDelayMs: undefined,
  llmTtftMs: undefined,
  textAggregationMs: undefined,
  ttsTtfbMs: undefined,
  queuedMs: undefined,
  llmCallCount: undefined,
  fillerUsed: false,
  backchannelUsed: false,
};

function buildMessage(
  marks: Partial<TurnTimestampState>,
  latency: Partial<TurnLatencyEvent> = {},
): BrowserMetricsMessage | undefined {
  return buildBrowserMetricsMessage(TURN, { ...NO_MARKS, ...marks, turnLatency: { ...SPARSE_LATENCY, ...latency } });
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function track(options?: TurnMetricsTrackerOptions) {
  const session = new VoiceAgentSession({ plugins: {} });
  const { bus } = session;
  const emitted: BrowserMetricsMessage[] = [];
  const metrics = collectPackets(bus, "metric.conversation");
  const disposers: Array<() => void> = [];
  new TurnMetricsTracker(session, (message) => emitted.push(message), undefined, options).wire(disposers);
  void session.start();
  cleanups.push(async () => {
    for (const dispose of disposers) dispose();
    await session.close();
  });
  return {
    bus,
    emitted,
    metrics,
    speechEnded: (atMs: number) => pushPacket(bus, "vad.speech_ended", TURN, {}, atMs),
    transcribed: (atMs: number) => pushPacket(bus, "stt.result", TURN, { text: "hello", confidence: 0.99 }, atMs),
    replied: (atMs: number) => pushPacket(bus, "llm.delta", TURN, { text: "hi there." }, atMs),
    spoke: (atMs: number) =>
      pushPacket(bus, "tts.audio", TURN, { audio: new Uint8Array(640), sampleRateHz: 16000 }, atMs),
    ended: (atMs: number) => pushPacket(bus, "tts.end", TURN, {}, atMs),
    playing: (atMs: number) => pushPacket(bus, "tts.playout_started", TURN, {}, atMs),
    played: (atMs: number, playedOutMs: number, complete: boolean) =>
      pushPacket(bus, "tts.playout_progress", TURN, { playedOutMs, complete }, atMs),
  };
}

describe("buildBrowserMetricsMessage", () => {
  it("returns undefined when the session never measured a voice TTFA for this turn", () => {
    expect(buildBrowserMetricsMessage(TURN, { ...NO_MARKS })).toBeUndefined();
  });

  it("copies the session's turn_latency verbatim and layers transport-only marks on top", () => {
    const marks = {
      speechEndMs: 1000,
      textReadyMs: 1500,
      firstAudioByteMs: 1700,
      firstAudioPlayedMs: 1900,
      lastAudioPlayedMs: 2500,
    };
    expect(buildMessage(marks, { llmTtftMs: 300, ttsTtfbMs: 200 })).toEqual({
      type: "metrics",
      turnId: TURN,
      correlationId: TURN,
      ttfaMs: 900,
      anchor: "speech_end",
      unattributedMs: 0,
      parts: [],
      llmTtftMs: 300,
      ttsTtfbMs: 200,
      fillerUsed: false,
      backchannelUsed: false,
      ...marks,
      ttfaPlayedMs: 900,
    });
  });

  it.each([
    "retrievalMs", "llmTtftMs", "ttsTtfbMs", "queuedMs", "speechEndMs", "ttfaPlayedMs", "eouBudgetMs", "endpointingOwner", "endpointingReason",
  ])("omits %s when it was not measured, instead of filling zeros", (field) => {
    const message = buildMessage({});
    expect(message).toBeDefined();
    expect(message).not.toHaveProperty(field);
  });

  it("derives the message from the stored turn_latency, not by recomputing from marks (rule 6 sabotage)", () => {
    const marks = { speechEndMs: 1000, firstAudioByteMs: 3000, firstAudioPlayedMs: 3000 };
    expect(buildMessage(marks, { ttfaMs: 1500, unattributedMs: 1500 })?.ttfaMs).toBe(1500);
  });

  it("sums hangover, stt-final, and endpoint delays into eouBudgetMs", () => {
    const message = buildMessage({ speechEndMs: 1000, sttFinalMs: 1250, eosMs: 1300, vadStopHangoverMs: 80 });
    expect(message?.eouBudgetMs).toEqual({
      vadStopHangoverMs: 80,
      sttFinalDelayMs: 250,
      endpointDelayMs: 50,
      totalMs: 380,
    });
  });

  it.each([
    ["speech_end", { speechEndMs: 1000, firstAudioPlayedMs: 1800 }, 800],
    ["eos", { eosMs: 1200, firstAudioPlayedMs: 1800 }, 600],
  ] as const)("anchors ttfaPlayedMs on %s", (anchor, marks, expected) => {
    expect(buildMessage(marks, { anchor })?.ttfaPlayedMs).toBe(expected);
  });

  it("omits ttfaPlayedMs when playout was never reported", () => {
    expect(buildMessage({ speechEndMs: 1000 })).not.toHaveProperty("ttfaPlayedMs");
  });

  it.each([
    ["reports the owner and reason", "smart_turn", {}, "end_of_speech"],
    ["reports force_finalized when the watchdog fired", "provider_stt", { forceFinalized: true }, "force_finalized"],
  ] as const)("%s for an end_of_speech decision", (_case, endpointingOwner, watchdog, reason) => {
    const message = buildMessage({ endpointingOwner, endpointingReason: "end_of_speech", ...watchdog });
    expect(message?.endpointingOwner).toBe(endpointingOwner);
    expect(message?.endpointingReason).toBe(reason);
  });
});

describe("TurnMetricsTracker", () => {
  describe("finalizeOnTtsEnd — the edge floor", () => {
    function driveTurnToAudio(options?: TurnMetricsTrackerOptions) {
      const turn = track(options);
      turn.speechEnded(500);
      turn.transcribed(700);
      turn.replied(900);
      turn.spoke(1100);
      return turn;
    }

    it("does not pre-empt a client that reports playout, keeping the played marks", async () => {
      const { emitted, played, ended } = driveTurnToAudio({ finalizeOnTtsEnd: true });
      played(1200, 40, false);
      ended(1300);
      await sleep(50);
      expect(emitted, "tts.end must not finalize a reporting client").toHaveLength(0);

      played(4000, 2800, true);
      await waitForCondition(() => emitted.length === 1);
      expect(emitted[0]).toMatchObject({ firstAudioPlayedMs: 1200, lastAudioPlayedMs: 4000, ttfaPlayedMs: 700 });
    });

    it("floors on tts.end for a client that never reports playout", async () => {
      const { emitted, ended } = driveTurnToAudio({ finalizeOnTtsEnd: true });
      ended(1300);
      await waitForCondition(() => emitted.length === 1);
      expect(emitted[0]!.ttfaMs).toBeGreaterThan(0);
      expect(emitted[0]!.firstAudioByteMs).toBe(1100);
      expect(emitted[0]!.firstAudioPlayedMs).toBeUndefined();
      expect(emitted[0]!.lastAudioPlayedMs).toBeUndefined();
    });

    it("leaves the Node path alone — no floor unless opted in", async () => {
      const { emitted, ended } = driveTurnToAudio();
      ended(1300);
      await sleep(50);
      expect(emitted, "default must not finalize on tts.end").toHaveLength(0);
    });
  });

  it("reports the retrieval time of the turn apart from the model's first token", async () => {
    const turn = track({ finalizeOnTtsEnd: true });
    turn.speechEnded(500);
    turn.transcribed(700);
    for (const value of ["120", "65"]) {
      pushPacket(turn.bus, "metric.conversation", TURN, { name: "reasoner.retrieval_ms", value });
    }
    turn.replied(900);
    turn.spoke(1100);
    turn.ended(1300);
    await waitForCondition(() => turn.emitted.length === 1);
    expect(turn.emitted[0]!.retrievalMs).toBe(185);
  });

  it("emits metrics once when playout completes, correlated to the turn", async () => {
    const turn = track();
    turn.speechEnded(10_000);
    turn.transcribed(10_200);
    turn.replied(10_450);
    await sleep(10);
    turn.spoke(10_600);
    turn.playing(10_600);
    turn.played(10_800, 200, false);
    turn.played(11_000, 120, true);
    await waitForCondition(() => turn.emitted.length === 1);
    expect(turn.emitted[0]).toMatchObject({
      type: "metrics",
      turnId: TURN,
      correlationId: TURN,
      llmTtftMs: 450,
      ttsTtfbMs: 150,
    });
  });

  it("records firstAudioPlayedMs from playout_started, not throttled progress", async () => {
    const turn = track();
    turn.speechEnded(1000);
    turn.spoke(1050);
    turn.playing(1100);
    turn.played(1300, 200, true);
    await waitForCondition(() => turn.emitted.length === 1);
    expect(turn.emitted[0]).toMatchObject({ firstAudioPlayedMs: 1100, ttfaPlayedMs: 100 });
  });

  it("drops partial turn state on interrupt without emitting metrics", async () => {
    const turn = track();
    turn.speechEnded(1000);
    pushPacket(turn.bus, "interrupt.tts", TURN, {}, 1100);
    turn.played(1200, 20, true);
    await sleep(20);
    expect(turn.emitted).toEqual([]);
  });

  it("records metrics.unmeasured_turn instead of a zero-filled row when the session never measured a voice TTFA", async () => {
    const turn = track();
    const unmeasured = () => turn.metrics.filter((metric) => metric.name === "metrics.unmeasured_turn");
    turn.replied(1000);
    turn.spoke(1350);
    turn.played(1500, 100, true);
    await waitForCondition(() => unmeasured().length === 1);
    expect(turn.emitted).toEqual([]);
    expect(unmeasured()[0]).toMatchObject({ contextId: TURN });
  });

  it("captures owner from the completing eos and force-finalize from the watchdog metric", async () => {
    const turn = track();
    pushPacket(turn.bus, "eos.turn_complete", TURN, {
      text: "hi",
      transcripts: [],
      endpointingOwner: "provider_stt",
      endpointingReason: "end_of_speech",
    }, 1000);
    turn.bus.push(Route.Background, {
      kind: "metric.conversation",
      contextId: TURN,
      timestampMs: 1050,
      name: "stt.force_finalized",
      value: "1",
    });
    await sleep(10);
    turn.spoke(1100);
    turn.ended(1150);
    turn.played(2000, 0, true);
    await waitForCondition(() => turn.emitted.length === 1);
    expect(turn.emitted[0]!.endpointingOwner).toBe("provider_stt");
    expect(turn.emitted[0]!.endpointingReason).toBe("force_finalized");
  });

  it("measures a native turn from its commit, with no eos packet and no endpointing owner", async () => {
    const turn = track({ finalizeOnTtsEnd: true });
    const commit = { contextId: TURN, exchangeId: "x1", timestampMs: 1100, turnId: "t1", text: "Fees?" };
    const response = { contextId: TURN, exchangeId: "x1", timestampMs: 1150, responseId: "r1" };
    turn.speechEnded(1000);
    turn.bus.push(Route.Main, { kind: "user.turn_committed", ...commit } as VoicePacket);
    turn.bus.push(Route.Main, { kind: "assistant.response_started", ...response } as VoicePacket);
    await sleep(10);
    turn.spoke(1300);
    await sleep(10);
    turn.ended(1400);
    await waitForCondition(() => turn.emitted.length === 1);
    expect(turn.emitted[0]).toMatchObject({ turnId: TURN, anchor: "speech_end", ttfaMs: 300, eouDelayMs: 100 });
    expect(turn.emitted[0]!.endpointingOwner).toBeUndefined();
  });
});
