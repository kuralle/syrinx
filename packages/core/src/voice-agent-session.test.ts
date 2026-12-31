import { afterEach, describe, it, expect, vi } from "vitest";
import { VoiceAgentSession, type VoiceAgentSessionConfig, type VoiceAgentSessionEvents } from "./voice-agent-session.js";
import {
  Route,
  type InteractionDecision,
  type InteractionObservation,
  type InteractionPolicy,
  type PipelineBus,
  type PluginConfig,
  type VoicePlugin,
} from "./index.js";
import { InMemoryMetricsExporter } from "./observability.js";
import type { Scheduler, ScheduledCallback } from "./scheduler.js";
import { ErrorCategory, type PacketKindMap, type TextToSpeechAudioPacket } from "./packets.js";
import {
  BYSTANDER_SPEAKER_TONE_HZ,
  PRIMARY_SPEAKER_TONE_HZ,
  ASSISTANT_ECHO_TONE_HZ,
  synthesizeTonePcm16,
} from "./primary-speaker-fixtures.js";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "./audio/pcm.js";
import { collectPackets, pushPacket } from "./testing.js";

const CHIRP = new Uint8Array([1, 2, 3, 4]);
const SILENT_10MS = new Uint8Array(320);
const ASSISTANT_INTERRUPTED = [expect.objectContaining({ kind: "interrupt.tts", contextId: "assistant-turn" })];

class CapturingPlugin implements VoicePlugin {
  config: PluginConfig | null = null;
  initializeCount = 0;
  forceFinalize = vi.fn();

  constructor(readonly endpointingCapability?: VoicePlugin["endpointingCapability"]) {}

  async initialize(_bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.initializeCount += 1;
    this.config = config;
  }

  async close(): Promise<void> {}
}

function stubPlugin<T extends object>(overrides: T): VoicePlugin & T {
  return { async initialize() {}, async close() {}, ...overrides };
}

function closeRecordingPlugins<K extends string>(closeOrder: string[], ...names: K[]): Record<K, VoicePlugin> {
  const entries = names.map((name) => [name, stubPlugin({ close: async () => void closeOrder.push(name) })]);
  return Object.fromEntries(entries) as Record<K, VoicePlugin>;
}

class CapturingInteractionPolicy implements InteractionPolicy {
  readonly observesAudioFrames = true;
  readonly observations: InteractionObservation[] = [];
  initializeCount = 0;
  closeCount = 0;
  initializedConfig: Record<string, unknown> | null = null;

  async initialize(config: Record<string, unknown>): Promise<void> {
    this.initializeCount += 1;
    this.initializedConfig = config;
  }

  observe(observation: InteractionObservation): readonly InteractionDecision[] {
    this.observations.push(observation);
    return [];
  }

  reset(): void {}

  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

class RecordingScheduler implements Scheduler {
  readonly timers = new Map<string, { delayMs: number; cb: ScheduledCallback }>();
  schedule(key: string, delayMs: number, cb: ScheduledCallback): void {
    this.timers.set(key, { delayMs, cb });
  }
  cancel(key: string): void {
    this.timers.delete(key);
  }
  pendingKeys(prefix: string): string[] {
    return [...this.timers.keys()].filter((k) => k.startsWith(prefix));
  }
}

class InterruptAwareStreamingTtsPlugin implements VoicePlugin {
  private interval: ReturnType<typeof setInterval> | undefined;
  interruptObservedAtMs = 0;

  async initialize(bus: PipelineBus): Promise<void> {
    bus.on("tts.text", ({ contextId }) => {
      this.interval ??= setInterval(() => {
        pushPacket(bus, "tts.audio", contextId, { audio: CHIRP, sampleRateHz: 16000 });
      }, 5);
    });
    bus.on("interrupt.tts", ({ contextId }) => {
      this.interruptObservedAtMs = performance.now();
      clearInterval(this.interval);
      pushPacket(bus, "tts.end", contextId);
    });
  }

  async close(): Promise<void> {
    clearInterval(this.interval);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const openSessions: VoiceAgentSession[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(openSessions.splice(0).map((session) => session.close()));
});

function createSession(
  config: Partial<VoiceAgentSessionConfig> = {},
  plugins: Record<string, VoicePlugin> = {},
): VoiceAgentSession {
  const pluginConfigs = Object.fromEntries(Object.keys(plugins).map((name) => [name, {}]));
  const session = new VoiceAgentSession({ ...config, plugins: { ...pluginConfigs, ...config.plugins } });
  for (const [name, plugin] of Object.entries(plugins)) session.registerPlugin(name, plugin);
  openSessions.push(session);
  return session;
}

async function startSession(...args: Parameters<typeof createSession>): Promise<VoiceAgentSession> {
  const session = createSession(...args);
  await session.start();
  return session;
}

function collectEvents<K extends keyof VoiceAgentSessionEvents>(session: VoiceAgentSession, event: K) {
  const events: Array<Parameters<VoiceAgentSessionEvents[K]>[0]> = [];
  const handler = (payload: Parameters<VoiceAgentSessionEvents[K]>[0]) => {
    events.push(payload);
  };
  session.on(event, handler as VoiceAgentSessionEvents[K]);
  return events;
}

function collectMetricNames(session: VoiceAgentSession): string[] {
  const names: string[] = [];
  session.bus.on("metric.conversation", (pkt) => {
    names.push(pkt.name);
  });
  return names;
}

function collectMetricValues(session: VoiceAgentSession, ...names: string[]): Array<{ name: string; value: string }> {
  const metrics: Array<{ name: string; value: string }> = [];
  session.bus.on("metric.conversation", ({ name, value }) => {
    if (names.includes(name)) metrics.push({ name, value });
  });
  return metrics;
}

const textsOf = (packets: ReadonlyArray<{ text: string }>) => packets.map((pkt) => pkt.text);

function pushBackground<K extends keyof PacketKindMap>(
  session: VoiceAgentSession,
  kind: K,
  contextId: string,
  fields: Omit<PacketKindMap[K], "kind" | "contextId" | "timestampMs">,
  timestampMs = Date.now(),
): void {
  session.bus.push(Route.Background, { ...fields, kind, contextId, timestampMs });
}

function pushAudio(session: VoiceAgentSession, contextId: string, audio: Uint8Array = CHIRP, timestampMs?: number): void {
  pushPacket(session.bus, "tts.audio", contextId, { audio, sampleRateHz: 16000 }, timestampMs);
}

function completeTurn(session: VoiceAgentSession, contextId: string, text: string, timestampMs?: number): void {
  pushPacket(session.bus, "eos.turn_complete", contextId, { text, transcripts: [] }, timestampMs);
}

function startSpeech(session: VoiceAgentSession, contextId: string, timestampMs?: number): void {
  pushPacket(session.bus, "vad.speech_started", contextId, { confidence: 0.99 }, timestampMs);
}

function continueSpeech(session: VoiceAgentSession, contextId: string, timestampMs: number): void {
  pushPacket(session.bus, "vad.speech_activity", contextId, {}, timestampMs);
}

async function startWithAssistantSpeaking(config: Partial<VoiceAgentSessionConfig>, audio = CHIRP) {
  const session = await startSession(config);
  const interrupts = collectPackets(session.bus, "interrupt.tts");
  const metrics = collectMetricNames(session);
  const vaqiMetrics = collectMetricValues(session, "vaqi.interruption", "interrupt.latency_ms");
  pushAudio(session, "assistant-turn", audio);
  await sleep(10);
  return { session, interrupts, metrics, vaqiMetrics };
}

async function startLatencySession(config: Partial<VoiceAgentSessionConfig> = {}) {
  const session = createSession(config);
  const events = collectEvents(session, "turn_latency");
  await session.start();
  return { session, events };
}

async function speakAfterEnrollment(toneHz: number, assistantAudio: Uint8Array) {
  const session = await startSession({ minInterruptionMs: 280 });
  const interrupts = collectPackets(session.bus, "interrupt.tts");
  const metrics = collectMetricNames(session);

  const enrollment = synthesizeTonePcm16({ frequencyHz: PRIMARY_SPEAKER_TONE_HZ, durationMs: 32 });
  const enrolledAt = Date.now();
  startSpeech(session, "user-enroll", enrolledAt);
  await sleep(0);
  for (let i = 0; i < 12; i += 1) {
    pushPacket(session.bus, "user.audio_received", "user-enroll", { audio: enrollment }, enrolledAt + i * 20);
  }
  pushPacket(session.bus, "vad.speech_ended", "user-enroll", {}, enrolledAt + 300);
  await sleep(10);

  pushAudio(session, "assistant-turn", assistantAudio);
  await sleep(10);

  const speech = synthesizeTonePcm16({ frequencyHz: toneHz, durationMs: 32 });
  const t0 = Date.now();
  startSpeech(session, "user-barge", t0);
  await sleep(0);
  for (let i = 0; i < 10; i += 1) {
    pushPacket(session.bus, "vad.audio", "user-barge", { audio: speech }, t0 + 20 + i * 30);
  }
  continueSpeech(session, "user-barge", t0 + 320);
  await sleep(20);
  return { interrupts, metrics };
}

describe("VoiceAgentSession", () => {
  it("owns an injected policy lifecycle and feeds decoded audio plus playout observations", async () => {
    const policy = new CapturingInteractionPolicy();
    const session = await startSession({
      interactionPolicy: policy,
      interactionPolicyConfig: { model_path: "/tmp/policy.onnx" },
    });

    pushPacket(session.bus, "user.audio_received", "turn-policy", { audio: new Uint8Array([0x34, 0x12, 0xcc, 0xff]) }, 1000);
    pushAudio(session, "turn-policy", new Uint8Array(640), 1100);
    await sleep(20);
    pushPacket(session.bus, "tts.playout_progress", "turn-policy", { playedOutMs: 20, complete: true }, 1200);
    await sleep(20);

    expect(policy.initializeCount).toBe(1);
    expect(policy.initializedConfig).toEqual({ model_path: "/tmp/policy.onnx" });
    const audioFrame = policy.observations.find((observation) => observation.kind === "audio_frame");
    expect(audioFrame).toMatchObject({ contextId: "turn-policy", timestampMs: 1000, sampleRateHz: 16000 });
    expect(audioFrame?.kind === "audio_frame" ? [...(audioFrame.audio ?? [])] : []).toEqual([4660, -52]);
    expect(policy.observations.filter((observation) => observation.kind === "playout_tick")).toEqual([
      expect.objectContaining({
        contextId: "turn-policy",
        ttsActive: true,
        sampleRateHz: 16000,
        audio: expect.any(Int16Array),
      }),
      expect.objectContaining({ contextId: "turn-policy", playedOutMs: 20, ttsActive: false }),
    ]);

    await session.close();
    expect(policy.closeCount).toBe(1);
  });

  it("threads the packet's true sample rate to the injected policy audio_frame (not a hardcoded 16k)", async () => {
    const policy = new CapturingInteractionPolicy();
    const session = await startSession({ interactionPolicy: policy });

    pushPacket(session.bus, "user.audio_received", "turn-rate", { audio: CHIRP, sampleRateHz: 24000 }, 2000);
    await sleep(20);

    const audioFrame = policy.observations.find((o) => o.kind === "audio_frame");
    expect(audioFrame).toMatchObject({ contextId: "turn-rate", sampleRateHz: 24000 });
  });

  it("cancels a pending interaction playout timer on close even after its turn completed", async () => {
    const scheduler = new RecordingScheduler();
    const session = await startSession({ interactionPolicy: new CapturingInteractionPolicy(), scheduler });

    pushAudio(session, "turn-x", new Uint8Array(640), 1000);
    pushPacket(session.bus, "tts.end", "turn-x", {}, 1100);
    await sleep(10);
    expect(scheduler.pendingKeys("interaction.playout:")).toEqual(["interaction.playout:turn-x"]);

    completeTurn(session, "turn-x", "done", 1200);
    await sleep(10);
    expect(scheduler.pendingKeys("interaction.playout:")).toEqual(["interaction.playout:turn-x"]);

    await session.close();
    expect(scheduler.pendingKeys("interaction.playout:")).toEqual([]);
  });

  it("does not initialize an injected policy when full-duplex defer mode owns interaction", async () => {
    const policy = new CapturingInteractionPolicy();
    const session = await startSession({ interactionPolicy: policy, fullDuplex: true });
    await session.close();

    expect(policy.initializeCount).toBe(0);
    expect(policy.closeCount).toBe(0);
    expect(policy.observations).toEqual([]);
  });

  it("makes an injected policy the sole endpoint owner while keeping provider STT initialized", async () => {
    const policy = new CapturingInteractionPolicy();
    const stt = new CapturingPlugin({ owner: "provider_stt", disableConfig: { emit_eos_on_final: false } });
    const eos = new CapturingPlugin({ owner: "smart_turn" });
    await startSession(
      { plugins: { stt: { emit_eos_on_final: true } }, endpointingOwner: "smart_turn", interactionPolicy: policy },
      { stt, eos },
    );

    expect(stt.initializeCount).toBe(1);
    expect(stt.config).toEqual({ emit_eos_on_final: false });
    expect(eos.initializeCount).toBe(0);
    expect(policy.initializeCount).toBe(1);
  });

  it("passes configured plugin options to each plugin during initialization", async () => {
    const stt = new CapturingPlugin();
    await startSession({ plugins: { stt: { api_key: "test-key", endpointing: 300 } } }, { stt });

    expect(stt.config).toEqual({ api_key: "test-key", endpointing: 300 });
  });

  it("force-finalizes STT when audio stops and no final result arrives", async () => {
    const stt = new CapturingPlugin();
    const session = await startSession({ sttForceFinalizeTimeoutMs: 10 }, { stt });

    pushPacket(session.bus, "stt.audio", "turn-1", { audio: CHIRP });
    await sleep(30);

    expect(stt.forceFinalize).toHaveBeenCalledTimes(1);
    expect(stt.forceFinalize).toHaveBeenCalledWith("turn-1");
  });

  it.each([
    ["a turn-final stt.result", Route.Main, "stt.result", { text: "hello", confidence: 0.99, isTurnFinal: true }],
    ["eos.turn_complete", Route.Main, "eos.turn_complete", { text: "hello", transcripts: [] }],
    ["turn.change", Route.Critical, "turn.change", { contextId: "turn-2", previousContextId: "turn-1", reason: "next" }],
    ["interrupt.detected", Route.Critical, "interrupt.detected", { source: "vad" }],
  ])("disarms STT force-finalization on %s", async (_label, route, kind, fields) => {
    const stt = new CapturingPlugin();
    const session = await startSession({ sttForceFinalizeTimeoutMs: 40 }, { stt });

    pushPacket(session.bus, "stt.audio", "turn-1", { audio: CHIRP });
    await sleep(5);
    session.bus.push(route, { kind, contextId: "turn-1", timestampMs: 0, ...fields });
    await sleep(70);

    expect(stt.forceFinalize).not.toHaveBeenCalled();
  });

  it.each([
    ["unmarked", {}],
    ["explicitly non-terminal", { isTurnFinal: false }],
  ])("keeps STT force-finalization armed after an %s segment final", async (_label, finality) => {
    const stt = new CapturingPlugin();
    const session = await startSession({ sttForceFinalizeTimeoutMs: 30 }, { stt });

    pushPacket(session.bus, "stt.audio", "turn-1", { audio: CHIRP });
    await sleep(5);
    pushPacket(session.bus, "stt.result", "turn-1", { text: "first segment", confidence: 0.99, ...finality });
    await sleep(60);

    expect(stt.forceFinalize).toHaveBeenCalledTimes(1);
    expect(stt.forceFinalize).toHaveBeenCalledWith("turn-1");
  });

  it.each([
    ["a guess", "stt.interim", { text: "two" }],
    ["a segment that does not end the turn", "stt.result", { text: "two", confidence: 0.99 }],
  ] as const)("asks the recogniser to finish when %s is left hanging while sound keeps coming", async (_label, kind, words) => {
    const session = await startSession({ sttForceFinalizeTimeoutMs: 40, endpointingOwner: "provider_stt" });
    const requests = collectPackets(session.bus, "stt.finalize");
    const sound = setInterval(() => pushPacket(session.bus, "stt.audio", "turn-1", { audio: CHIRP }), 5);

    await sleep(80);
    expect(requests).toEqual([]);
    pushPacket(session.bus, kind, "turn-1", words);
    await sleep(80);
    clearInterval(sound);

    expect(requests).toEqual([expect.objectContaining({ contextId: "turn-1" })]);
  });

  it("fans user audio out to recorder, VAD, STT, and EOS routes", async () => {
    const session = await startSession({ endpointingOwner: "smart_turn" });
    const routes = (["record.user_audio", "vad.audio", "stt.audio", "eos.audio"] as const).map((kind) =>
      collectPackets(session.bus, kind),
    );

    const audio = new Uint8Array([1, 2, 3, 4]);
    pushPacket(session.bus, "user.audio_received", "turn-1", { audio });
    await sleep(20);

    for (const packets of routes) {
      expect(packets).toHaveLength(1);
      expect(packets[0]!.audio).toBe(audio);
    }
  });

  it("G2/WBS-1: surfaces delegate.query/delegate.result packets as delegate_query/delegate_result session events", async () => {
    const session = await startSession();
    const queries = collectEvents(session, "delegate_query");
    const results = collectEvents(session, "delegate_result");

    const query = { query: "When is the deadline?", toolId: "call_1", toolName: "consult_knowledge" };
    const result = { ...query, answer: "March 31.", durationMs: 42, grounded: true };
    pushBackground(session, "delegate.query", "turn-1", query);
    pushBackground(session, "delegate.result", "turn-1", result);
    await sleep(20);

    expect(queries).toEqual([{ tsMs: expect.any(Number), turnId: "turn-1", ...query }]);
    expect(results).toEqual([{ tsMs: expect.any(Number), turnId: "turn-1", ...result }]);
  });

  it("surfaces control and blocked delegate metadata through the existing result event", async () => {
    const session = await startSession();
    const results = collectEvents(session, "delegate_result");

    const control = { name: "handoff", payload: { targetAgent: "billing" } };
    const blocked = { userFacingMessage: "I cannot help with that." };
    pushBackground(session, "delegate.result", "turn-control", {
      query: "route me",
      answer: "",
      durationMs: 1,
      grounded: false,
      control,
    });
    pushBackground(session, "delegate.result", "turn-blocked", {
      query: "blocked request",
      answer: "I cannot help with that.",
      durationMs: 2,
      grounded: false,
      blocked,
    });
    await sleep(20);

    expect(results).toEqual([
      expect.objectContaining({ turnId: "turn-control", control }),
      expect.objectContaining({ turnId: "turn-blocked", blocked }),
    ]);
  });

  it("routes llm.client_message to agent_client_message and never feeds it to TTS", async () => {
    const session = await startSession();
    const messages = collectEvents(session, "agent_client_message");
    const ttsText = collectPackets(session.bus, "tts.text");

    pushPacket(session.bus, "llm.client_message", "turn-cm", { payload: { card: "invoice", amount: "42.00" } });
    await sleep(20);

    expect(messages).toEqual([
      expect.objectContaining({ turnId: "turn-cm", payload: { card: "invoice", amount: "42.00" } }),
    ]);
    expect(ttsText).toEqual([]);
  });

  it("drops a client-message delivered for a turn already interrupted by barge-in", async () => {
    const session = await startSession();
    const messages = collectEvents(session, "agent_client_message");
    const metrics = collectMetricNames(session);

    pushPacket(session.bus, "interrupt.detected", "turn-cm", { source: "vad" });
    await sleep(20);
    pushPacket(session.bus, "llm.client_message", "turn-cm", { payload: { card: "stale" } });
    await sleep(20);

    expect(messages).toEqual([]);
    expect(metrics).toContain("llm.client_message_ignored_after_interrupt");
  });

  describe("turn_latency", () => {
    it("emits a decomposed turn_latency session event on first TTS audio", async () => {
      const exporter = new InMemoryMetricsExporter();
      const { session, events } = await startLatencySession({
        metricsExporter: exporter,
        observability: { sessionId: "session-1", provider: "cascade", model: "model-1", region: "region-1" },
      });

      const t0 = 100_000;
      pushPacket(session.bus, "vad.speech_ended", "turn-1", {}, t0);
      await sleep(10);
      completeTurn(session, "turn-1", "what are the lab fees", t0 + 200);
      await sleep(10);
      pushPacket(session.bus, "llm.delta", "turn-1", { text: "The fee is ten dollars." }, t0 + 900);
      await sleep(10);
      pushAudio(session, "turn-1", SILENT_10MS, t0 + 1150);
      pushPacket(session.bus, "tts.end", "turn-1", {}, t0 + 1200);
      await sleep(20);

      expect(events).toEqual([
        {
          tsMs: expect.any(Number),
          turnId: "turn-1",
          ttfaMs: 1150,
          anchor: "speech_end",
          eouDelayMs: 200,
          llmTtftMs: 700,
          textAggregationMs: 0,
          ttsTtfbMs: 250,
          unattributedMs: 0,
          parts: [
            { name: "end_of_turn", ms: 200, owner: "provider_stt" },
            { name: "model", ms: 700, owner: "llm" },
            { name: "voice", ms: 250, owner: "tts" },
          ],
          fillerUsed: false,
          backchannelUsed: false,
        },
      ]);

      const histograms = exporter.histograms.filter((h) => h.name.startsWith("turn."));
      expect(histograms.map((h) => [h.name, h.valueMs])).toEqual([
        ["turn.ttfa_ms", 1150],
        ["turn.eou_delay_ms", 200],
        ["turn.llm_ttft_ms", 700],
        ["turn.text_aggregation_ms", 0],
        ["turn.tts_ttfb_ms", 250],
        ["turn.unattributed_ms", 0],
      ]);
      for (const histogram of histograms) {
        expect(histogram.tags).toEqual({
          provider: "cascade",
          model: "model-1",
          region: "region-1",
          cancelled: "false",
          layer: "infrastructure",
          anchor: "speech_end",
          filler_used: "false",
          backchannel_used: "false",
        });
        expect(histogram.tags).not.toHaveProperty("sessionId");
        expect(histogram.tags).not.toHaveProperty("speechId");
      }
    });

    it("names the tool the caller waited for", async () => {
      const { session, events } = await startLatencySession();
      const t0 = Date.now() - 1000;
      completeTurn(session, "turn-1", "where is my order", t0);
      await sleep(10);
      pushPacket(session.bus, "llm.tool_call", "turn-1", { toolId: "1", toolName: "find_order", toolArgs: {} }, t0 + 400);
      await sleep(10);
      pushPacket(session.bus, "llm.tool_result", "turn-1", { toolId: "1", toolName: "find_order", result: "found" });
      await sleep(10);
      pushPacket(session.bus, "llm.delta", "turn-1", { text: "It is on" }, t0 + 1300);
      pushPacket(session.bus, "llm.delta", "turn-1", { text: " its way." }, t0 + 1400);
      await sleep(10);
      pushAudio(session, "turn-1", SILENT_10MS, t0 + 1600);
      pushPacket(session.bus, "tts.end", "turn-1");
      await sleep(20);

      const { parts, ttfaMs } = events[0]!;
      expect(parts.map(({ name, owner }) => [name, owner])).toEqual([
        ["model", "llm"],
        ["tools", "find_order"],
        ["first_sentence", "syrinx"],
        ["voice", "tts"],
      ]);
      expect(parts.reduce((sum, { ms }) => sum + ms, 0)).toBe(ttfaMs);
      expect(parts[1]!.ms).toBeGreaterThanOrEqual(600);
      expect(parts[1]!.ms).toBeLessThan(800);
    });

    it("counts only what happened before the first sound when a waiting line was the first sound", async () => {
      const session = createSession({ waitingLines: { afterMs: 30, everyMs: 10_000, say: () => "One moment." } });
      session.registerPlugin("tts", { initialize: async () => {}, close: async () => {} });
      const events = collectEvents(session, "turn_latency");
      await session.start();
      completeTurn(session, "turn-1", "where is my order", Date.now());
      const lines = collectPackets(session.bus, "tts.text");
      await sleep(50);
      pushPacket(session.bus, "llm.tool_call", "turn-1", { toolId: "1", toolName: "find_order", toolArgs: {} });
      await vi.waitFor(() => expect(lines).toHaveLength(1));
      pushAudio(session, "turn-1", SILENT_10MS, Date.now());
      await sleep(60);
      pushPacket(session.bus, "llm.tool_result", "turn-1", { toolId: "1", toolName: "find_order", result: "found" });
      pushPacket(session.bus, "llm.delta", "turn-1", { text: "It is on its way." });
      pushPacket(session.bus, "llm.done", "turn-1", { text: "" });
      pushPacket(session.bus, "tts.end", "turn-1");
      await vi.waitFor(() => expect(events).toHaveLength(1));
      const { parts, ttfaMs } = events[0]!;
      expect(parts.reduce((sum, { ms }) => sum + ms, 0)).toBe(ttfaMs);
      expect(parts.map(({ name }) => name)).toEqual(expect.arrayContaining(["model", "tools"]));
    });

    it("says that it does not know what took the time when the end of the turn was never reported", async () => {
      const { session, events } = await startLatencySession();
      const t0 = 700_000;
      pushPacket(session.bus, "vad.speech_ended", "turn-1", {}, t0);
      await sleep(10);
      pushPacket(session.bus, "llm.delta", "turn-1", { text: "Hello." }, t0 + 300);
      await sleep(10);
      pushAudio(session, "turn-1", SILENT_10MS, t0 + 600);
      await sleep(20);
      expect(events[0]!.parts).toEqual([
        { name: "unknown", ms: 300, owner: "unknown" },
        { name: "voice", ms: 300, owner: "tts" },
      ]);
    });

    it("does not count from the end of an earlier turn's speech when that end was noticed late", async () => {
      const { session, events } = await startLatencySession();
      const t0 = 800_000;
      pushPacket(session.bus, "vad.speech_ended", "turn-2", {}, t0);
      await sleep(5);
      pushPacket(session.bus, "vad.speech_started", "turn-2", { confidence: 1 }, t0 + 4_000);
      await sleep(5);
      completeTurn(session, "turn-2", "two of those please", t0 + 5_000);
      await sleep(5);
      pushPacket(session.bus, "llm.delta", "turn-2", { text: "Two added." }, t0 + 5_800);
      await sleep(5);
      pushAudio(session, "turn-2", SILENT_10MS, t0 + 6_000);
      pushPacket(session.bus, "tts.end", "turn-2");
      await sleep(20);
      expect(events).toEqual([expect.objectContaining({ ttfaMs: 1_000, anchor: "eos" })]);
    });

    it("still emits turn_latency when a barge-in interrupts before tts.end", async () => {
      const { session, events } = await startLatencySession();

      const t0 = 600_000;
      pushPacket(session.bus, "vad.speech_ended", "barged-turn", {}, t0);
      await sleep(10);
      completeTurn(session, "barged-turn", "hello", t0 + 100);
      await sleep(10);
      pushPacket(session.bus, "llm.delta", "barged-turn", { text: "Hi." }, t0 + 300);
      await sleep(10);
      pushAudio(session, "barged-turn", SILENT_10MS, t0 + 700);
      await sleep(10);
      pushPacket(session.bus, "interrupt.detected", "barged-turn", { source: "vad" }, t0 + 900);
      await sleep(20);

      expect(events).toEqual([expect.objectContaining({ ttfaMs: 700, anchor: "speech_end" })]);
    });

    it("emits turn_latency when the realtime front rotates contextId mid-turn", async () => {
      const { session, events } = await startLatencySession();

      const t0 = 500_000;
      const rotation = { previousContextId: "ctx-a", reason: "realtime_response_started" };
      pushPacket(session.bus, "vad.speech_ended", "ctx-a", {}, t0);
      await sleep(10);
      pushPacket(session.bus, "turn.change", "ctx-b", rotation, t0 + 200);
      await sleep(10);
      pushPacket(session.bus, "llm.delta", "ctx-b", { text: "Hi." }, t0 + 300);
      await sleep(10);
      pushAudio(session, "ctx-b", SILENT_10MS, t0 + 600);
      await sleep(20);

      expect(events).toEqual([expect.objectContaining({ ttfaMs: 600, anchor: "speech_end" })]);
    });

    it("reports the reply's latency when the client opens its next turn before the reply starts", async () => {
      const { session, events } = await startLatencySession();

      const t0 = 550_000;
      pushPacket(session.bus, "vad.speech_ended", "asked", {}, t0);
      await sleep(10);
      completeTurn(session, "asked", "what are the lab fees", t0 + 200);
      await sleep(10);
      pushPacket(session.bus, "turn.change", "next", { previousContextId: "asked", reason: "websocket_audio_turn" }, t0 + 250);
      await sleep(10);
      pushPacket(session.bus, "llm.delta", "asked", { text: "Ten dollars." }, t0 + 900);
      await sleep(10);
      pushAudio(session, "asked", SILENT_10MS, t0 + 1150);
      pushPacket(session.bus, "tts.end", "asked", {}, t0 + 1200);
      await sleep(20);

      expect(events).toEqual([
        expect.objectContaining({ turnId: "asked", ttfaMs: 1150, eouDelayMs: 200, llmTtftMs: 700, ttsTtfbMs: 250 }),
      ]);
    });

    it("does not carry prior-context text stages into a new native turn", async () => {
      const exporter = new InMemoryMetricsExporter();
      const { session, events } = await startLatencySession({ metricsExporter: exporter });

      const t0 = 600_000;
      const rotation = { previousContextId: "idle-prior", reason: "realtime_response_started" };
      pushPacket(session.bus, "llm.delta", "idle-prior", { text: "The previous answer." }, t0 - 100);
      pushPacket(session.bus, "vad.speech_ended", "native-response", {}, t0);
      pushPacket(session.bus, "turn.change", "native-response", rotation, t0 + 1);
      await sleep(20);
      pushAudio(session, "native-response", SILENT_10MS, t0 + 798);
      await sleep(20);

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        turnId: "native-response",
        anchor: "speech_end",
        ttfaMs: 798,
        unattributedMs: 798,
      });
      expect(events[0]?.llmTtftMs).toBeUndefined();
      expect(events[0]?.textAggregationMs).toBeUndefined();
      expect(events[0]?.ttsTtfbMs).toBeUndefined();
      expect(exporter.histograms.filter((h) => h.name.startsWith("turn.")).map((h) => h.name)).toEqual([
        "turn.ttfa_ms",
        "turn.unattributed_ms",
      ]);
    });

    it("emits turn_latency when first audio arrives before eos", async () => {
      const { session, events } = await startLatencySession();

      const t0 = 400_000;
      pushPacket(session.bus, "vad.speech_ended", "native-turn", {}, t0);
      await sleep(10);
      pushBackground(session, "metric.conversation", "native-turn", { name: "llm.call_started", value: "1" }, t0 + 50);
      pushBackground(session, "metric.conversation", "native-turn", { name: "llm.pass_ttft_ms", value: "100" }, t0 + 50);
      await sleep(10);
      pushPacket(session.bus, "llm.delta", "native-turn", { text: "Hello." }, t0 + 100);
      await sleep(10);
      pushAudio(session, "native-turn", SILENT_10MS, t0 + 400);
      await sleep(10);
      completeTurn(session, "native-turn", "hello", t0 + 1_000);
      await sleep(20);

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        turnId: "native-turn",
        ttfaMs: 400,
        anchor: "speech_end",
        llmTtftMs: 100,
        textAggregationMs: 0,
        ttsTtfbMs: 300,
        unattributedMs: 0,
        llmCallCount: 1,
        llmPassTtftMs: [100],
      });
    });

    it("turn_latency anchors TTFA to eos when no VAD speech-end was seen, and marks filler turns", async () => {
      const { session, events } = await startLatencySession({ latencyFillerEnabled: true });

      const t0 = 200_000;
      completeTurn(session, "turn-2", "tell me about registration holds", t0);
      await sleep(10);
      pushAudio(session, "turn-2", SILENT_10MS, t0 + 400);
      pushPacket(session.bus, "tts.end", "turn-2", {}, t0 + 450);
      await sleep(20);

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        turnId: "turn-2",
        ttfaMs: 400,
        anchor: "eos",
        fillerUsed: true,
        backchannelUsed: false,
        unattributedMs: 0,
      });
      expect(events[0]!.eouDelayMs).toBeUndefined();
    });

    it("includes provider passes that finish after first audio", async () => {
      const { session, events } = await startLatencySession();
      const pushMetric = (name: string, value: string, timestampMs: number) =>
        pushPacket(session.bus, "metric.conversation", "tool-turn", { name, value }, timestampMs);

      const t0 = 700_000;
      pushPacket(session.bus, "vad.speech_ended", "tool-turn", {}, t0);
      completeTurn(session, "tool-turn", "check the fee", t0 + 200);
      pushMetric("llm.call_started", "1", t0 + 200);
      pushMetric("llm.pass_ttft_ms", "100", t0 + 300);
      pushPacket(session.bus, "llm.delta", "tool-turn", { text: "Let me check." }, t0 + 300);
      await sleep(20);
      pushAudio(session, "tool-turn", SILENT_10MS, t0 + 400);
      pushMetric("llm.call_started", "1", t0 + 600);
      pushMetric("llm.pass_ttft_ms", "200", t0 + 800);
      pushPacket(session.bus, "llm.done", "tool-turn", { text: "Let me check. The fee is ten dollars." }, t0 + 900);
      pushPacket(session.bus, "tts.end", "tool-turn", {}, t0 + 950);
      await sleep(20);

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        turnId: "tool-turn",
        ttfaMs: 400,
        eouDelayMs: 200,
        llmTtftMs: 100,
        textAggregationMs: 0,
        ttsTtfbMs: 100,
        unattributedMs: 0,
        llmCallCount: 2,
        llmPassTtftMs: [100, 200],
      });
    });

    it("does not emit turn_latency for audio without a voice or endpoint anchor", async () => {
      const { session, events } = await startLatencySession();

      pushAudio(session, "text-only", SILENT_10MS, 500_400);
      await sleep(20);

      expect(events).toEqual([]);
    });

    it("emits turn_latency when the media loop dispatches first tts.audio before the Main anchor", async () => {
      const t0 = 900_000;
      const { session, events } = await startLatencySession();

      pushPacket(session.bus, "vad.speech_ended", "media-first-turn", {}, t0);
      pushAudio(session, "media-first-turn", SILENT_10MS, t0 + 350);
      await sleep(50);

      expect(events).toEqual([
        expect.objectContaining({ turnId: "media-first-turn", ttfaMs: 350, anchor: "speech_end" }),
      ]);
    });

    it("emits turn_latency exactly once when the Main anchor lands before first tts.audio", async () => {
      const { session, events } = await startLatencySession();

      const t0 = 910_000;
      pushPacket(session.bus, "vad.speech_ended", "anchor-first-turn", {}, t0);
      await sleep(20);
      completeTurn(session, "anchor-first-turn", "hello", t0 + 100);
      await sleep(20);
      pushAudio(session, "anchor-first-turn", SILENT_10MS, t0 + 500);
      pushPacket(session.bus, "tts.end", "anchor-first-turn", {}, t0 + 550);
      await sleep(50);

      expect(events).toEqual([
        expect.objectContaining({ turnId: "anchor-first-turn", ttfaMs: 500, anchor: "speech_end" }),
      ]);
    });

    it("carries a pending turn_latency across contextId rotation when audio beat the anchor", async () => {
      const t0 = 920_000;
      const { session, events } = await startLatencySession();

      const rotation = { previousContextId: "ctx-a", reason: "realtime_response_started" };
      pushPacket(session.bus, "vad.speech_ended", "ctx-a", {}, t0 + 100);
      pushPacket(session.bus, "turn.change", "ctx-b", rotation, t0 + 150);
      pushAudio(session, "ctx-b", SILENT_10MS, t0 + 400);
      await sleep(50);

      expect(events).toEqual([expect.objectContaining({ turnId: "ctx-b", ttfaMs: 300, anchor: "speech_end" })]);
    });

    it("does not emit turn_latency for text-injected audio even when media beats Main", async () => {
      const t0 = 930_000;
      const { session, events } = await startLatencySession();

      pushAudio(session, "text-injected", SILENT_10MS, t0 + 200);
      pushPacket(session.bus, "llm.delta", "text-injected", { text: "Injected reply with no voice anchor." }, t0 + 100);
      await sleep(50);

      expect(events).toEqual([]);
    });

    it("turn_latency is not emitted for an interrupted turn", async () => {
      const { session, events } = await startLatencySession();

      const t0 = 300_000;
      completeTurn(session, "turn-3", "hello there", t0);
      await sleep(10);
      pushPacket(session.bus, "interrupt.detected", "turn-3", {}, t0 + 100);
      await sleep(10);
      pushAudio(session, "turn-3", SILENT_10MS, t0 + 300);
      await sleep(20);

      expect(events).toEqual([]);
    });
  });

  describe("session_start", () => {
    it("decomposes startup latency and omits absent stage fields", () => {
      const session = createSession();
      const events = collectEvents(session, "session_start");

      session.noteSessionStart({
        connectedAtMs: 1000,
        admissionStartedAtMs: 1100,
        admissionEndedAtMs: 1400,
        readyAtMs: 2000,
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ tsMs: 2000, totalMs: 1000, transportMs: 100, admissionMs: 300, unattributedMs: 600 });
      expect(events[0]).not.toHaveProperty("pluginInitMs");
    });

    it("reports unattributedMs as totalMs minus the resolved stages, and ignores a second noteSessionStart", () => {
      const session = createSession();
      const events = collectEvents(session, "session_start");

      const boundaries = {
        connectedAtMs: 0,
        admissionStartedAtMs: 50,
        admissionEndedAtMs: 150,
        pluginInitStartedAtMs: 200,
        readyAtMs: 500,
      };
      session.noteSessionStart(boundaries);
      session.noteSessionStart(boundaries);

      expect(events).toEqual([
        { tsMs: 500, totalMs: 500, transportMs: 50, admissionMs: 100, pluginInitMs: 300, unattributedMs: 50 },
      ]);
    });
  });

  describe("tool call cues", () => {
    const CALL = { toolId: "t1", toolName: "consult_knowledge" };

    async function startToolCall(config: Partial<VoiceAgentSessionConfig>) {
      const session = await startSession(config);
      const cues = collectEvents(session, "tool_call_cue");
      const backchannels = collectPackets(session.bus, "interaction.backchannel");
      const interrupts = collectPackets(session.bus, "interrupt.tts");
      pushPacket(session.bus, "llm.tool_call", "turn-1", { ...CALL, toolArgs: { query: "fees" } });
      return { session, cues, phases: () => cues.map((cue) => cue.phase), backchannels, interrupts };
    }

    it("IP-C3: tool_call_cue.delayed emits interaction.backchannel end-to-end", async () => {
      const { backchannels } = await startToolCall({ delayCueAfterMs: 30 });
      await sleep(70);

      expect(backchannels).toHaveLength(1);
      expect(backchannels[0]).toMatchObject({ contextId: "turn-1", cue: "mm_hmm" });
    });

    it("speaks and keeps the reply after a slow tool", async () => {
      const { session, backchannels } = await startToolCall({ delayCueAfterMs: 30 });
      const errors = collectEvents(session, "error");
      const spoken = collectPackets(session.bus, "tts.text");
      await sleep(70);
      pushPacket(session.bus, "llm.tool_result", "turn-1", { ...CALL, result: "answer" });
      pushPacket(session.bus, "llm.delta", "turn-1", { text: "Your visit is booked." });
      pushPacket(session.bus, "llm.done", "turn-1", { text: "Your visit is booked." });
      await sleep(20);

      expect(backchannels).toHaveLength(1);
      expect(errors).toEqual([]);
      expect(spoken.map(({ text }) => text).join("")).toBe("Your visit is booked.");
      expect(session.speculativeTranscript("turn-1")).toMatchObject([{ role: "assistant", text: "Your visit is booked." }]);
    });

    it("G3/WBS-3: tool-call lifecycle cues fire started → delayed → complete", async () => {
      const { session, cues, phases } = await startToolCall({ delayCueAfterMs: 30 });
      await sleep(70);
      pushPacket(session.bus, "llm.tool_result", "turn-1", { ...CALL, result: "answer" });
      await sleep(20);

      expect(phases()).toEqual(["started", "delayed", "complete"]);
      expect(cues[0]).toMatchObject({ turnId: "turn-1", ...CALL });
      expect(cues[1]!.afterMs).toBe(30);
    });

    it("G3/WBS-3: no delayed cue when the result beats the timer", async () => {
      const { session, phases } = await startToolCall({ delayCueAfterMs: 5000 });
      pushPacket(session.bus, "llm.tool_result", "turn-1", { ...CALL, result: "fast answer" });
      await sleep(30);

      expect(phases()).toEqual(["started", "complete"]);
    });

    it("G3/WBS-3: timer 0 disables the delayed cue", async () => {
      const { phases } = await startToolCall({ delayCueAfterMs: 0 });
      await sleep(30);

      expect(phases()).toEqual(["started"]);
    });

    it("G3/WBS-3: llm.error while a tool call is pending fires the failed cue", async () => {
      const { session, cues, phases } = await startToolCall({ delayCueAfterMs: 0 });
      await sleep(10);
      pushPacket(session.bus, "llm.error", "turn-1", {
        component: "bridge",
        category: ErrorCategory.NetworkTimeout,
        cause: new Error("delegate failed"),
        isRecoverable: true,
      });
      await sleep(30);

      expect(phases()).toEqual(["started", "failed"]);
      expect(cues[1]!.toolId).toBe("t1");
    });

    it("G3/WBS-3 (R5): barge-in fails the pending cue and the interrupt path is unaffected", async () => {
      const { session, phases, interrupts } = await startToolCall({ delayCueAfterMs: 5000, minInterruptionMs: 0 });
      await sleep(10);
      pushPacket(session.bus, "interrupt.detected", "turn-1", { source: "client" });
      await sleep(30);

      expect(phases()).toEqual(["started", "failed"]);
      expect(interrupts.map((pkt) => pkt.contextId)).toContain("turn-1");
    });
  });

  it("emits normalized debug events for bus packets", async () => {
    const session = createSession();
    const reader = session.debugEvents.getReader();
    await session.start();

    pushPacket(session.bus, "user.text_received", "turn-1", { text: "hello" });

    let first = await reader.read();
    while (!first.done && first.value?.data.kind !== "user.text_received") {
      first = await reader.read();
    }
    reader.releaseLock();

    expect(first.value).toMatchObject({
      component: "bus",
      type: "packet",
      data: { context_id: "turn-1", route: "Main", kind: "user.text_received" },
    });

    await session.close();
  });

  it("finalizes plugins in deterministic reverse stage order", async () => {
    const closeOrder: string[] = [];
    const session = await startSession({}, closeRecordingPlugins(closeOrder, "recorder", "tts", "vad", "stt"));
    await session.close();

    expect(closeOrder).toEqual(["vad", "tts", "stt", "recorder"]);
  });

  it("shares one in-flight close across concurrent callers", async () => {
    const close = vi.fn(() => sleep(20));
    const session = await startSession({}, { recorder: stubPlugin({ close }) });
    await Promise.all([session.close(), session.close(), session.close()]);

    expect(close).toHaveBeenCalledTimes(1);
    expect(session.state).toBe("closed");
  });

  it("tears down initialized plugins in reverse order after init failure", async () => {
    const closeOrder: string[] = [];
    const session = createSession({}, {
      ...closeRecordingPlugins(closeOrder, "recorder", "stt"),
      tts: stubPlugin({
        initialize: async () => {
          throw new Error("init failed");
        },
      }),
    });
    const errors = collectEvents(session, "error");

    await expect(session.start()).rejects.toThrow("Initialization failed at tts/tts");
    await sleep(20);

    expect(session.state).toBe("failed");
    expect(closeOrder).toEqual(["stt", "recorder"]);
    expect(errors).toEqual([
      expect.objectContaining({
        stage: "init.tts",
        message: expect.stringContaining("Initialization failed: tts/tts"),
      }),
    ]);
  });

  it("switches audio to text immediately and tears down audio plugins in background", async () => {
    const closeOrder: string[] = [];
    const session = await startSession({}, closeRecordingPlugins(closeOrder, "stt", "tts", "vad"));
    const completed = collectPackets(session.bus, "mode.switch_completed");

    await session.switchMode("text");
    await sleep(30);

    expect(completed).toEqual([expect.objectContaining({ kind: "mode.switch_completed", mode: "text" })]);
    expect(closeOrder).toEqual(["vad", "tts", "stt"]);
  });

  it("routes EOS completions to normalized user input", async () => {
    const session = await startSession();
    const userInputs = collectPackets(session.bus, "user.input");

    const turn = { contextId: "turn-1", timestampMs: Date.now(), text: "hello world" };
    pushPacket(session.bus, "eos.turn_complete", "turn-1", {
      text: "hello world",
      transcripts: [{ kind: "stt.result", ...turn, confidence: 0.9, language: "en-US" }],
    });
    await sleep(20);

    expect(userInputs).toEqual([
      { kind: "user.input", ...turn, timestampMs: expect.any(Number), language: "en-US" },
    ]);
  });

  it.each([
    [
      "routes sentence-complete LLM output to TTS text and done packets",
      ["Hello ", "there. How can I help"],
      ["Hello there.", "How can I help"],
      ["How can I help"],
    ],
    [
      "flushes final LLM tails to TTS when the provider completes",
      ["You should contact your instructor and upload their email"],
      ["You should contact your instructor and upload their email"],
      ["You should contact your instructor and upload their email"],
    ],
  ])("%s", async (_name, deltas, spoken, flushedTails) => {
    const session = await startSession();
    const ttsText = collectPackets(session.bus, "tts.text");
    const ttsDone = collectPackets(session.bus, "tts.done");
    const flushed = collectMetricValues(session, "tts.final_tail_flushed");

    for (const text of deltas) pushPacket(session.bus, "llm.delta", "turn-1", { text });
    pushPacket(session.bus, "llm.done", "turn-1", { text: deltas.join("") });
    await sleep(40);

    const envelope = { contextId: "turn-1", timestampMs: expect.any(Number) };
    expect(ttsText).toEqual(spoken.map((text) => ({ kind: "tts.text", ...envelope, text })));
    expect(ttsDone).toEqual([{ kind: "tts.done", ...envelope, text: deltas.join("") }]);
    expect(flushed.map((metric) => metric.value)).toEqual(flushedTails);
  });

  it("speaks a sentence that ends in a number before the lookup it announces", async () => {
    const session = await startSession();
    const ttsText = collectPackets(session.bus, "tts.text");

    pushPacket(session.bus, "llm.delta", "turn-1", { text: "I am looking up order 4412." });
    pushPacket(session.bus, "llm.tool_call", "turn-1", { toolId: "1", toolName: "lookup", toolArgs: {} });
    await sleep(20);

    expect(ttsText.map(({ text }) => text)).toEqual(["I am looking up order 4412."]);
  });

  it("streams non-English terminal punctuation as complete TTS text", async () => {
    const session = await startSession();
    const ttsText = collectPackets(session.bus, "tts.text");

    pushPacket(session.bus, "llm.delta", "turn-1", { text: "手続きできます。次の文はまだ" });
    pushPacket(session.bus, "llm.done", "turn-1", { text: "手続きできます。次の文はまだ" });
    await sleep(40);

    const envelope = { kind: "tts.text", contextId: "turn-1", timestampMs: expect.any(Number) };
    expect(ttsText).toEqual([
      { ...envelope, text: "手続きできます。" },
      { ...envelope, text: "次の文はまだ" },
    ]);
  });

  it("routes TTS audio to assistant recording", async () => {
    const session = await startSession();
    const recorded = collectPackets(session.bus, "record.assistant_audio");

    pushAudio(session, "turn-1", CHIRP);
    await sleep(20);

    expect(recorded).toEqual([
      {
        kind: "record.assistant_audio",
        contextId: "turn-1",
        timestampMs: expect.any(Number),
        audio: CHIRP,
        sampleRateHz: 16000,
        truncate: false,
      },
    ]);
  });

  it("normalizes outbound TTS audio before assistant recording when opted in", async () => {
    const session = await startSession({ outboundLoudness: { targetRms: 8000, maxGainStep: 10 } });
    const forwarded = collectPackets(session.bus, "tts.audio");
    const recorded = collectPackets(session.bus, "record.assistant_audio");

    const input = pcm16SamplesToBytes(new Int16Array(320).fill(1000));
    pushAudio(session, "turn-loudness", input);
    await sleep(20);

    expect(recorded).toHaveLength(1);
    expect(forwarded).toHaveLength(1);
    const output = pcm16BytesToSamples(recorded[0]!.audio);
    expect(output).not.toEqual(pcm16BytesToSamples(input));
    expect(forwarded[0]!.audio).toEqual(recorded[0]!.audio);
    expect(Math.sqrt(output.reduce((sum, sample) => sum + sample * sample, 0) / output.length)).toBe(8000);
    expect(Math.max(...output)).toBeLessThanOrEqual(32767);
    expect(Math.min(...output)).toBeGreaterThanOrEqual(-32768);
  });

  it("rejects TTS audio without sample-rate metadata before recording it", async () => {
    const session = await startSession();
    const recorded = collectPackets(session.bus, "record.assistant_audio");
    const errors = collectEvents(session, "error");

    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "turn-missing-rate",
      timestampMs: Date.now(),
      audio: CHIRP,
    } as unknown as TextToSpeechAudioPacket);
    await sleep(20);

    expect(recorded).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({
        stage: "pipeline.error",
        message: "tts.audio sampleRateHz must be a positive integer",
      }),
    ]);
  });

  describe("idle timeout", () => {
    async function startIdleTimeoutDuringPlayout(durationMs: number) {
      vi.useFakeTimers();
      vi.setSystemTime(0);
      const session = await startSession({
        idleTimeout: {
          durationMs,
          maxConsecutive: 0,
          escalationMessages: ["still there?"],
          disconnectAfterMax: false,
        },
      });
      const injected = collectPackets(session.bus, "inject.message");
      pushPacket(session.bus, "behavior.idle_timeout_start", "turn-1");
      await vi.advanceTimersByTimeAsync(0);
      pushAudio(session, "turn-1", new Uint8Array(3200));
      await vi.advanceTimersByTimeAsync(0);
      return injected;
    }

    it("uses TTS audio sample-rate metadata for idle playback timing", async () => {
      const injected = await startIdleTimeoutDuringPlayout(100);

      await vi.advanceTimersByTimeAsync(199);
      expect(injected).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(textsOf(injected)).toEqual(["still there?"]);
    });

    it("does not ask whether the caller is still there while they are still talking", async () => {
      const injected = await startIdleTimeoutDuringPlayout(1000);
      pushPacket(openSessions.at(-1)!.bus, "tts.end", "turn-1");
      await vi.advanceTimersByTimeAsync(900);
      for (const text of ["So", "So I went", "So I went into the account page"]) {
        pushPacket(openSessions.at(-1)!.bus, "stt.interim", "turn-2", { text });
        await vi.advanceTimersByTimeAsync(900);
      }
      expect(injected).toEqual([]);

      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(0);
      expect(textsOf(injected)).toEqual(["still there?"]);
    });

    it("durationMs:0 disables the idle timeout, including the extend/playout path", async () => {
      const injected = await startIdleTimeoutDuringPlayout(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(injected).toEqual([]);
    });

    it.each(["vad", "client"])("checks on the caller when a %s interruption is not followed by a turn", async (source) => {
      const session = await startSession({ idleTimeout: { durationMs: 40, maxConsecutive: 0, escalationMessages: ["Hello?"] } }, { stt: new CapturingPlugin() });
      const spoken = collectPackets(session.bus, "tts.text");
      pushPacket(session.bus, "llm.delta", "turn-1", { text: "Welcome to the shop." });
      await sleep(5);
      session.bus.push(Route.Critical, { kind: "interrupt.detected", contextId: "turn-1", timestampMs: Date.now(), source });
      await sleep(80);
      expect(spoken.map(({ text }) => text)).toContain("Hello?");
    });

    it("leaves no idle timer behind when a start packet trails in during close()", async () => {
      const scheduler = new RecordingScheduler();
      let bus!: PipelineBus;
      const trailing = stubPlugin({
        initialize: async (sessionBus: PipelineBus) => {
          bus = sessionBus;
        },
        close: async () => {
          pushPacket(bus, "behavior.idle_timeout_start", "turn-1");
          await sleep(10);
        },
      });
      const session = await startSession({ scheduler }, { tts: trailing });
      expect(scheduler.pendingKeys("voice.idle_timeout")).toHaveLength(1);

      await session.close();
      expect(scheduler.pendingKeys("voice.idle_timeout")).toEqual([]);
    });
  });

  describe("user transcript across the segments of one turn", () => {
    const [FIRST, SECOND, THIRD] = ["Hi. I'm Maya Chen.", "Can I still add biology", "and what form do I submit?"] as const;
    const WHOLE_TURN = `${FIRST} ${SECOND} ${THIRD}`;

    async function hearTurn(finals: readonly string[], turnText: string) {
      const session = await startSession();
      const userInputs = collectPackets(session.bus, "user.input");
      const outputs = collectEvents(session, "user_input_final");
      for (const text of finals) {
        pushPacket(session.bus, "vad.speech_started", "turn-1", { confidence: 1 });
        pushPacket(session.bus, "stt.interim", "turn-1", { text });
        pushPacket(session.bus, "stt.result", "turn-1", { text, confidence: 0.9 });
        await sleep(5);
      }
      pushPacket(session.bus, "eos.turn_complete", "turn-1", { text: turnText, transcripts: [] });
      await sleep(20);
      const history = () =>
        session.committedTranscript().filter(({ role }) => role === "user").map(({ text }) => text);
      return { session, userInputs, outputs, history };
    }

    it("reports and remembers each sentence once when speech restarts mid-turn", async () => {
      const { outputs, userInputs, history } = await hearTurn([FIRST, SECOND, THIRD], WHOLE_TURN);

      expect(textsOf(outputs)).toEqual([FIRST, `${FIRST} ${SECOND}`, WHOLE_TURN, WHOLE_TURN]);
      expect(textsOf(userInputs)).toEqual([WHOLE_TURN]);
      expect(history()).toEqual([WHOLE_TURN]);
    });

    it("does not repeat earlier segments when a final restates the turn so far", async () => {
      const { outputs, history } = await hearTurn([FIRST, `${FIRST} ${SECOND}`, WHOLE_TURN], WHOLE_TURN);

      expect(textsOf(outputs)).toEqual([FIRST, `${FIRST} ${SECOND}`, WHOLE_TURN, WHOLE_TURN]);
      expect(history()).toEqual([WHOLE_TURN]);
    });

    it("keeps every segment when the turn ends with only the last one", async () => {
      const { history } = await hearTurn([FIRST, SECOND], SECOND);
      expect(history()).toEqual([`${FIRST} ${SECOND}`]);
    });

    it("starts a new message for the next turn in the same context", async () => {
      const { session, history } = await hearTurn([FIRST], FIRST);
      pushPacket(session.bus, "vad.speech_started", "turn-1", { confidence: 1 });
      pushPacket(session.bus, "stt.result", "turn-1", { text: SECOND, confidence: 0.9 });
      pushPacket(session.bus, "eos.turn_complete", "turn-1", { text: SECOND, transcripts: [] });
      await sleep(20);
      expect(history()).toEqual([FIRST, SECOND]);
    });
  });

  it("routes context injections to the bridge without creating spoken LLM output", async () => {
    const injectContext = vi.fn();
    const session = await startSession({}, { bridge: stubPlugin({ injectContext }) });
    const deltas = collectPackets(session.bus, "llm.delta");
    const ttsText = collectPackets(session.bus, "tts.text");

    pushPacket(session.bus, "inject.message", "observer-turn", { text: "Use the verified deadline.", mode: "context" });
    await sleep(20);

    expect(injectContext.mock.calls.map(([text]) => text)).toEqual(["Use the verified deadline."]);
    expect(deltas).toEqual([]);
    expect(ttsText).toEqual([]);
  });

  it("routes stt.reconfigure bus packets to the STT plugin's sttReconfigure seam", async () => {
    const reconfigure = vi.fn();
    const session = await startSession({}, { stt: stubPlugin({ sttReconfigure: { reconfigure } }) });

    const partial = { keyterms: ["account number"] as const, endpointingMs: 120 };
    pushPacket(session.bus, "stt.reconfigure", "turn-1", { partial });
    await sleep(20);

    expect(reconfigure).toHaveBeenCalledTimes(1);
    expect(reconfigure).toHaveBeenCalledWith(partial);
  });

  it("stt.reconfigure with no STT plugin does not throw", async () => {
    const session = await startSession();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    pushPacket(session.bus, "stt.reconfigure", "turn-1", { partial: { keyterms: ["otp"] } });
    await sleep(20);

    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("keeps omitted or speak injections on the synthetic TTS path and starts idle timeout", async () => {
    const session = await startSession();
    const idleStarts = collectPackets(session.bus, "behavior.idle_timeout_start");
    const deltas = collectPackets(session.bus, "llm.delta");
    const dones = collectPackets(session.bus, "llm.done");

    pushPacket(session.bus, "inject.message", "spoken-injection", { text: "Please say this.", mode: "speak" });
    await sleep(20);

    expect(textsOf(deltas)).toEqual(["Please say this."]);
    expect(textsOf(dones)).toEqual(["Please say this."]);
    expect(idleStarts.map((pkt) => pkt.contextId)).toContain("spoken-injection");
  });

  it("stops assistant audio output within 50ms of VAD barge-in", async () => {
    const tts = new InterruptAwareStreamingTtsPlugin();
    const session = await startSession({ minInterruptionMs: 0 }, { tts });
    const recordedAtMs: number[] = [];
    session.bus.on("record.assistant_audio", () => {
      recordedAtMs.push(performance.now());
    });
    const interrupts = collectPackets(session.bus, "interrupt.tts");

    pushPacket(session.bus, "tts.text", "assistant-turn", { text: "stream until interrupted" });
    while (recordedAtMs.length < 2) await sleep(1);

    const vadDetectedAtMs = performance.now();
    startSpeech(session, "user-barge-in");
    await sleep(80);

    const lastAudioAfterVadMs = Math.max(0, ...recordedAtMs.map((timestampMs) => timestampMs - vadDetectedAtMs));
    expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
    expect(tts.interruptObservedAtMs - vadDetectedAtMs).toBeLessThan(50);
    expect(lastAudioAfterVadMs).toBeLessThan(50);
  });

  it("commits a barge-in only after speech is sustained past minInterruptionMs, with no speaker enrolled", async () => {
    const { session, interrupts, metrics } = await startWithAssistantSpeaking({ minInterruptionMs: 280 });

    const t0 = Date.now();
    startSpeech(session, "user", t0);
    continueSpeech(session, "user", t0 + 100);
    await sleep(20);
    expect(interrupts).toEqual([]);

    continueSpeech(session, "user", t0 + 300);
    await sleep(20);

    expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
    expect(metrics).toContain("interrupt.committed_after_ms");
    expect(metrics).not.toContain("interrupt.suppressed_non_primary");
  });

  it("fullDuplex:true runs the interaction policy observe-only (no VAD-driven interrupt)", async () => {
    const { session, interrupts } = await startWithAssistantSpeaking({ minInterruptionMs: 280, fullDuplex: true });

    const t0 = Date.now();
    startSpeech(session, "user", t0);
    continueSpeech(session, "user", t0 + 100);
    await sleep(20);
    continueSpeech(session, "user", t0 + 300);
    await sleep(20);

    expect(interrupts).toEqual([]);
  });

  it("fullDuplex:true still honors a direct client interrupt (executor survives defer mode) (IP-C2 regression)", async () => {
    const { session, interrupts } = await startWithAssistantSpeaking({ minInterruptionMs: 280, fullDuplex: true });

    session.requestClientInterrupt("assistant-turn");
    await sleep(20);

    expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
  });

  it("stt.partial carries wordTimings but does NOT itself drive barge-in (IP-C4 no-double-drive guard)", async () => {
    const { session, interrupts } = await startWithAssistantSpeaking({ minInterruptionMs: 280 });

    const t0 = Date.now();
    const wordTimings = [{ word: "wait", startMs: 0, endMs: 200, confidence: 0.9 }];
    pushPacket(session.bus, "stt.partial", "user", { text: "wait actually I need", wordTimings }, t0);
    pushPacket(session.bus, "stt.partial", "user", { text: "wait actually I need something else", wordTimings }, t0 + 400);
    await sleep(20);

    expect(interrupts).toEqual([]);
  });

  it("commits a barge-in from provider STT interim transcripts when no VAD plugin is registered", async () => {
    const { session, interrupts, metrics } = await startWithAssistantSpeaking({ minInterruptionMs: 280 });

    const t0 = Date.now();
    pushPacket(session.bus, "stt.interim", "user", { text: "wait actually" }, t0);
    await sleep(20);
    expect(interrupts).toEqual([]);

    pushPacket(session.bus, "stt.interim", "user", { text: "wait actually I need something else" }, t0 + 300);
    await sleep(20);

    expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
    expect(metrics).toContain("interrupt.committed_after_ms");
  });

  it("commits a barge-in from one provider stt.result when minInterruptionMs is 0", async () => {
    const { session, interrupts } = await startWithAssistantSpeaking({ minInterruptionMs: 0 });

    pushPacket(session.bus, "stt.result", "user", { text: "wait actually", confidence: 0.92 });
    await sleep(20);

    expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
  });

  it("commits a barge-in from one provider stt.result once minInterruptionMs elapses with no further evidence", async () => {
    const { session, interrupts } = await startWithAssistantSpeaking({ minInterruptionMs: 120 });

    pushPacket(session.bus, "stt.result", "user", { text: "wait actually", confidence: 0.92 });
    await sleep(40);
    expect(interrupts).toEqual([]);
    await sleep(160);

    expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
  });

  it.each([
    ["low-confidence", 0, "wait actually", 0.3, "interrupt.suppressed_low_confidence"],
    ["low-confidence", 60, "wait actually", 0.3, "interrupt.suppressed_low_confidence"],
  ])(
    "suppresses a single %s provider stt.result with minInterruptionMs=%s",
    async (_label, minInterruptionMs, text, confidence, metric) => {
      const { session, interrupts, metrics } = await startWithAssistantSpeaking({ minInterruptionMs });

      pushPacket(session.bus, "stt.result", "user", { text, confidence });
      await sleep(140);

      expect(interrupts).toEqual([]);
      expect(metrics).toContain(metric);
    },
  );

  it("attaches cached stt.partial wordTimings to the next barge-in observation (IP-C4)", async () => {
    const policy = new CapturingInteractionPolicy();
    const session = await startSession({ interactionPolicy: policy, minInterruptionMs: 280 });

    const wordTimings = [{ word: "wait", startMs: 100, endMs: 300, confidence: 0.9 }];
    pushPacket(session.bus, "stt.partial", "user", { text: "wait actually", wordTimings });
    pushPacket(session.bus, "stt.interim", "user", { text: "wait actually" });
    await sleep(20);

    expect(policy.observations).toContainEqual(
      expect.objectContaining({ kind: "stt_partial", text: "wait actually", wordTimings }),
    );
  });

  it("emits interrupt.onset_to_logic_cancel_ms and stamps interrupt.tts/llm with detected onset", async () => {
    const session = await startSession();
    const onsetMetrics = collectMetricValues(session, "interrupt.onset_to_logic_cancel_ms");
    const ttsInterrupts = collectPackets(session.bus, "interrupt.tts");
    const llmInterrupts = collectPackets(session.bus, "interrupt.llm");

    const onset = 1_700_000_000_000;
    pushPacket(session.bus, "interrupt.detected", "assistant-turn", { source: "vad" }, onset);
    await sleep(10);

    expect(onsetMetrics).toEqual([
      { name: "interrupt.onset_to_logic_cancel_ms", value: expect.stringMatching(/^\d+$/) },
    ]);
    expect(Number(onsetMetrics[0]!.value)).toBeGreaterThanOrEqual(0);
    expect(ttsInterrupts).toEqual([
      expect.objectContaining({ kind: "interrupt.tts", contextId: "assistant-turn", timestampMs: onset }),
    ]);
    expect(llmInterrupts).toEqual([
      expect.objectContaining({ kind: "interrupt.llm", contextId: "assistant-turn", timestampMs: onset }),
    ]);
  });

  describe("interruptibility after tts.end", () => {
    const AUDIO_100MS = new Uint8Array(3200);
    const AUDIO_800MS = new Uint8Array(25600);

    async function startEndedSynthesis(audio: Uint8Array) {
      const session = await startSession({ minInterruptionMs: 0 });
      const interrupts = collectPackets(session.bus, "interrupt.tts");
      pushAudio(session, "assistant-turn", audio);
      pushPacket(session.bus, "tts.end", "assistant-turn");
      return { session, interrupts };
    }

    it("keeps the assistant interruptible after tts.end until its audio finishes playing out", async () => {
      const { session, interrupts } = await startEndedSynthesis(AUDIO_800MS);
      await sleep(60);

      startSpeech(session, "user");
      await sleep(20);

      expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
    });

    it("releases the assistant context once its playout estimate elapses", async () => {
      const { session, interrupts } = await startWithAssistantSpeaking({ minInterruptionMs: 0 }, AUDIO_100MS);
      await sleep(10);
      pushPacket(session.bus, "tts.end", "assistant-turn");
      await sleep(250);

      startSpeech(session, "user");
      await sleep(20);

      expect(interrupts).toEqual([]);
    });

    it("keeps the context interruptible past the duration estimate while the transport reports active playout", async () => {
      const { session, interrupts } = await startEndedSynthesis(AUDIO_100MS);
      pushPacket(session.bus, "tts.playout_progress", "assistant-turn", { playedOutMs: 40, complete: false });
      await sleep(200);

      startSpeech(session, "user");
      await sleep(20);

      expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
    });

    it("releases the assistant context when the transport reports playout complete", async () => {
      const { session, interrupts } = await startEndedSynthesis(AUDIO_800MS);
      pushPacket(session.bus, "tts.playout_progress", "assistant-turn", { playedOutMs: 800, complete: true });
      await sleep(20);

      startSpeech(session, "user");
      await sleep(20);

      expect(interrupts).toEqual([]);
    });
  });

  it("suppresses a short speech blip during playback without interrupting the agent", async () => {
    const { session, interrupts, metrics } = await startWithAssistantSpeaking({ minInterruptionMs: 280 });

    const t0 = Date.now();
    startSpeech(session, "user", t0);
    continueSpeech(session, "user", t0 + 90);
    pushPacket(session.bus, "vad.speech_ended", "user", {}, t0 + 130);
    await sleep(30);

    expect(interrupts).toEqual([]);
    expect(metrics).toContain("interrupt.suppressed_short_speech");
  });

  it("emits vaqi.latency_ms once per turn from user stop to first assistant audio", async () => {
    const session = await startSession();
    const metrics = collectMetricValues(session, "vaqi.latency_ms");

    pushPacket(session.bus, "vad.speech_ended", "turn-1", {}, 1000);
    await sleep(0);
    pushAudio(session, "turn-1", CHIRP, 1350);
    pushAudio(session, "turn-1", new Uint8Array([5, 6, 7, 8]), 1400);
    await sleep(20);

    expect(metrics).toEqual([{ name: "vaqi.latency_ms", value: "350" }]);
  });

  it("emits vaqi.interruption and interrupt.latency_ms when a barge-in is committed via the gate", async () => {
    const { session, vaqiMetrics } = await startWithAssistantSpeaking({ minInterruptionMs: 200 });

    startSpeech(session, "user", 5000);
    continueSpeech(session, "user", 5300);
    await sleep(20);

    expect(vaqiMetrics).toContainEqual({ name: "vaqi.interruption", value: "1" });
    expect(vaqiMetrics).toContainEqual({ name: "interrupt.latency_ms", value: "300" });
  });

  it("reports no reaction time when the client asked for the interruption, as nothing was measured", async () => {
    const { session, vaqiMetrics } = await startWithAssistantSpeaking({});
    session.requestClientInterrupt("assistant-turn");
    await sleep(20);
    expect(vaqiMetrics).toEqual([{ name: "vaqi.interruption", value: "1" }]);
  });

  it("emits vaqi.interruption immediately when the interruption gate is disabled", async () => {
    const { session, vaqiMetrics } = await startWithAssistantSpeaking({ minInterruptionMs: 0 });

    startSpeech(session, "user-barge-in");
    await sleep(20);

    expect(vaqiMetrics.filter((metric) => metric.name === "vaqi.interruption")).toEqual([
      { name: "vaqi.interruption", value: "1" },
    ]);
  });

  it("emits vaqi.missed_response when no assistant audio arrives within the window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const session = await startSession({ vaqiMissedResponseMs: 2000 });
    const metrics = collectMetricValues(session, "vaqi.missed_response");

    pushPacket(session.bus, "vad.speech_ended", "turn-1");
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(1999);
    expect(metrics).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(metrics).toHaveLength(1);
    expect(Number(metrics[0]!.value)).toBeGreaterThanOrEqual(2000);
  });

  it("cancels vaqi.missed_response timer on session close to avoid leaks", async () => {
    const session = await startSession({ vaqiMissedResponseMs: 30 });
    const metrics = collectMetricValues(session, "vaqi.missed_response");

    pushPacket(session.bus, "vad.speech_ended", "turn-1");
    await sleep(10);
    await session.close();
    await sleep(60);

    expect(metrics).toEqual([]);
  });

  describe("a caller who carries on before the reply is heard", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function callerCarriesOn() {
      const session = await startSession({ minInterruptionMs: 280 }, { tts: stubPlugin({}) });
      vi.useFakeTimers();
      const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms);
      const played = collectPackets(session.bus, "tts.audio");
      const ended = collectPackets(session.bus, "tts.end");
      const interrupts = collectPackets(session.bus, "interrupt.tts");
      completeTurn(session, "turn-1", "I'm calling about my order.");
      await sleep(5);
      startSpeech(session, "turn-2");
      await sleep(5);
      return {
        session,
        played: () => played.map(({ contextId }) => contextId),
        ended: () => ended.map(({ contextId }) => contextId),
        interrupted: () => interrupts.map(({ contextId }) => contextId),
        reply: async () => {
          pushAudio(session, "turn-1");
          pushAudio(session, "turn-1");
          pushPacket(session.bus, "tts.end", "turn-1");
          await sleep(5);
        },
        hear: async (text: string) => {
          pushPacket(session.bus, "stt.interim", "turn-2", { text });
          await sleep(5);
        },
        stopTalking: async () => {
          pushPacket(session.bus, "vad.speech_ended", "turn-2");
          await sleep(5);
        },
        wait: sleep,
      };
    }

    it("never hears a reply to half of what they said", async () => {
      const call = await callerCarriesOn();
      await call.reply();
      await call.hear("It was due on Tuesday");
      await call.stopTalking();

      expect(call.played()).toEqual([]);
      expect(call.interrupted()).toEqual(["turn-1"]);
    });

    it("cancels the reply before its first sound when the words come first", async () => {
      const call = await callerCarriesOn();
      await call.hear("It was due on Tuesday");
      await call.reply();
      await call.stopTalking();

      expect(call.played()).toEqual([]);
      expect(call.interrupted()).toEqual(["turn-1"]);
    });

    it.each([
      ["before", true],
      ["after", false],
    ])("never hears a reply that was ready %s they stopped, when their words come late", async (_when, readyFirst) => {
      const call = await callerCarriesOn();
      if (readyFirst) await call.reply();
      await call.stopTalking();
      if (!readyFirst) await call.reply();
      await call.wait(400);
      await call.hear("It was due on Tuesday");
      await call.wait(5000);

      expect(call.played()).toEqual([]);
      expect(call.interrupted()).toEqual(["turn-1"]);
    });

    it("never hears the reply when they spoke for a second and the words took longer still", async () => {
      const call = await callerCarriesOn();
      await call.reply();
      await call.wait(1000);
      await call.stopTalking();
      await call.wait(1500);
      await call.hear("five four");
      await call.wait(5000);

      expect(call.played()).toEqual([]);
      expect(call.interrupted()).toEqual(["turn-1"]);
    });

    it("hears the whole reply soon after a cough", async () => {
      const call = await callerCarriesOn();
      await call.reply();
      await call.stopTalking();
      expect(call.played()).toEqual([]);
      expect(call.ended()).toEqual([]);
      await call.wait(800);

      expect(call.played()).toEqual(["turn-1", "turn-1"]);
      expect(call.ended()).toEqual(["turn-1"]);
      expect(call.interrupted()).toEqual([]);
    });

    it("still gets an answer when a noise starts and never stops", async () => {
      const call = await callerCarriesOn();
      await call.reply();
      await call.wait(1000);
      expect(call.played()).toEqual([]);
      await call.wait(4000);

      expect(call.played()).toEqual(["turn-1", "turn-1"]);
    });

    it("keeps both halves of what they said, and not the answer they never heard", async () => {
      const call = await callerCarriesOn();
      pushPacket(call.session.bus, "llm.delta", "turn-1", { text: "What is your order number?" });
      pushPacket(call.session.bus, "llm.done", "turn-1", { text: "What is your order number?" });
      await call.wait(5);
      await call.reply();
      await call.hear("It was due on Tuesday");
      completeTurn(call.session, "turn-2", "It was due on Tuesday.");
      await call.wait(5);

      expect(call.session.committedTranscript().map(({ role, text }) => [role, text])).toEqual([
        ["user", "I'm calling about my order."],
        ["user", "It was due on Tuesday."],
      ]);
    });

    it("hears only the answer to their latest turn", async () => {
      const call = await callerCarriesOn();
      await call.reply();
      completeTurn(call.session, "turn-2", "Okay.");
      await call.stopTalking();
      pushAudio(call.session, "turn-2");
      await call.wait(5);

      expect(call.played()).toEqual(["turn-2"]);
    });
  });

  it("remembers what both sides said once the client opens the next turn", async () => {
    const session = await startSession();
    const errors: unknown[] = [];
    session.on("error", (error) => errors.push(error));
    const reply = (kind: "llm.delta" | "llm.done", text: string) => pushPacket(session.bus, kind, "turn-1", { text });

    pushPacket(session.bus, "stt.result", "turn-1", { text: "My name is John Tan.", confidence: 1 });
    completeTurn(session, "turn-1", "My name is John Tan.");
    reply("llm.delta", "Thanks, John. ");
    await sleep(5);
    pushPacket(session.bus, "turn.change", "turn-2", { previousContextId: "turn-1", reason: "websocket_audio_turn" });
    await sleep(5);
    reply("llm.delta", "How can I help?");
    reply("llm.done", "Thanks, John. How can I help?");
    await sleep(5);

    expect(textsOf(session.committedTranscript())).toEqual(["My name is John Tan.", "Thanks, John. How can I help?"]);
    expect(errors).toEqual([]);
  });

  it.each([
    ["an agent without a voice", false],
    ["a call switched to text", true],
  ])("keeps the written reply of %s in the transcript when the next turn comes", async (_case, hasVoice) => {
    const session = await startSession({ minInterruptionMs: 280 }, hasVoice ? { tts: stubPlugin({}) } : {});
    if (hasVoice) await session.switchMode("text");
    await sleep(5);
    const interrupts = collectPackets(session.bus, "interrupt.tts");
    completeTurn(session, "turn-1", "Where is my order?");
    pushPacket(session.bus, "llm.delta", "turn-1", { text: "It ships today." });
    pushPacket(session.bus, "llm.done", "turn-1", { text: "It ships today." });
    await sleep(5);
    startSpeech(session, "turn-2");
    pushPacket(session.bus, "stt.interim", "turn-2", { text: "Great, thanks for that" });
    completeTurn(session, "turn-2", "Great, thanks for that.");
    await sleep(5);

    expect(textsOf(session.committedTranscript())).toEqual(["Where is my order?", "It ships today.", "Great, thanks for that."]);
    expect(interrupts).toEqual([]);
  });

  it("lets the reply play over noise that never stopped since before the turn ended", async () => {
    const session = await startSession({ minInterruptionMs: 280 });
    const played = collectPackets(session.bus, "tts.audio");
    const interrupts = collectPackets(session.bus, "interrupt.tts");
    const t0 = Date.now();
    startSpeech(session, "turn-1", t0 - 5000);
    await sleep(5);
    completeTurn(session, "turn-1", "Where is my order?");
    await sleep(5);
    pushAudio(session, "turn-1");
    await sleep(5);
    continueSpeech(session, "turn-1", t0 + 500);
    await sleep(10);

    expect(played).toHaveLength(1);
    expect(interrupts).toEqual([]);
  });

  it("does not fire a stale barge-in if the assistant finishes during the gate window", async () => {
    const { session, interrupts, metrics } = await startWithAssistantSpeaking({ minInterruptionMs: 280 });

    const t0 = Date.now();
    startSpeech(session, "user", t0);
    pushPacket(session.bus, "tts.end", "assistant-turn", {}, t0 + 50);
    await sleep(10);
    continueSpeech(session, "user", t0 + 300);
    await sleep(20);

    expect(interrupts).toEqual([]);
    expect(metrics).toContain("interrupt.gate_resolved_after_tts_end");
  });

  it("speaks a graceful fallback when the LLM fails a turn (never fail silently)", async () => {
    const session = await startSession({ errorFallbackText: "One moment please." });
    const ttsText = collectPackets(session.bus, "tts.text");
    const metrics = collectMetricNames(session);

    pushPacket(session.bus, "llm.error", "turn-1", {
      component: "llm",
      category: ErrorCategory.NetworkTimeout,
      cause: new Error("provider timeout"),
      isRecoverable: true,
    });
    await sleep(50);

    expect(metrics).toContain("error.fallback_spoken");
    expect(textsOf(ttsText).join(" ")).toContain("One moment please.");
  });

  it("does not speak an LLM fallback for a TTS failure (needs canned audio, not the broken TTS)", async () => {
    const session = await startSession({ errorFallbackText: "One moment please." });
    const metrics = collectMetricNames(session);

    pushPacket(session.bus, "tts.error", "turn-1", {
      component: "tts",
      category: ErrorCategory.NetworkTimeout,
      cause: new Error("tts down"),
      isRecoverable: true,
    });
    await sleep(30);

    expect(metrics).not.toContain("error.fallback_spoken");
  });

  it("fires the TTS stall watchdog when output goes silent mid-utterance", async () => {
    const session = await startSession({ ttsStallMs: 30 });
    const metrics = collectMetricNames(session);
    const ttsErrors = collectPackets(session.bus, "tts.error");

    pushAudio(session, "turn-1");
    await sleep(90);

    expect(metrics).toContain("tts.stall_detected");
    expect(ttsErrors.map((e) => e.category)).toContain("network_timeout");
  });

  it("does not fire the TTS stall watchdog when tts.end arrives", async () => {
    const session = await startSession({ ttsStallMs: 30 });
    const metrics = collectMetricNames(session);

    pushAudio(session, "turn-1");
    await sleep(10);
    pushPacket(session.bus, "tts.end", "turn-1");
    await sleep(60);

    expect(metrics).not.toContain("tts.stall_detected");
  });

  describe("input cadence watchdog", () => {
    async function startReceivingAudio(config: Partial<VoiceAgentSessionConfig>) {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      const session = await startSession(config);
      const metrics = collectMetricNames(session);
      const pipelineErrors = collectPackets(session.bus, "pipeline.error");
      const receiveAudio = async () => {
        pushPacket(session.bus, "user.audio_received", "turn-1", { audio: CHIRP });
        await vi.advanceTimersByTimeAsync(0);
      };
      await receiveAudio();
      const expectNoStall = () => {
        expect(metrics).not.toContain("input.cadence_stall_ms");
        expect(pipelineErrors).toEqual([]);
      };
      return { metrics, pipelineErrors, receiveAudio, expectNoStall };
    }

    it("test:input_stall_emits_recovery — fires recoverable pipeline.error and metric when inbound audio stalls", async () => {
      const { metrics, pipelineErrors, expectNoStall } = await startReceivingAudio({ inputCadenceTimeoutMs: 2000 });

      await vi.advanceTimersByTimeAsync(1999);
      expectNoStall();

      await vi.advanceTimersByTimeAsync(1);
      expect(metrics).toContain("input.cadence_stall_ms");
      expect(pipelineErrors).toEqual([
        expect.objectContaining({
          category: "network_timeout",
          isRecoverable: true,
          cause: expect.objectContaining({ message: "inbound audio stalled" }),
        }),
      ]);
    });

    it("test:cadence_reset_on_audio — inbound audio before the window resets the cadence watchdog", async () => {
      const { receiveAudio, expectNoStall } = await startReceivingAudio({ inputCadenceTimeoutMs: 2000 });

      await vi.advanceTimersByTimeAsync(1500);
      await receiveAudio();
      await vi.advanceTimersByTimeAsync(1999);

      expectNoStall();
    });

    it("does not arm the input cadence watchdog when inputCadenceTimeoutMs is 0", async () => {
      const { expectNoStall } = await startReceivingAudio({});

      await vi.advanceTimersByTimeAsync(60_000);

      expectNoStall();
    });
  });

  it("truncates recorded audio on barge-in and does not reopen TTS from late LLM or TTS packets", async () => {
    const session = await startSession({ minInterruptionMs: 0 });
    const ttsText = collectPackets(session.bus, "tts.text");
    const ttsDone = collectPackets(session.bus, "tts.done");
    const recorded = collectPackets(session.bus, "record.assistant_audio");
    const metrics = collectMetricNames(session);

    pushAudio(session, "assistant-turn");
    await sleep(20);
    startSpeech(session, "user-barge-in");
    await sleep(20);

    const recording = { kind: "record.assistant_audio", contextId: "assistant-turn" };
    const truncatedRecording = [
      expect.objectContaining({ ...recording, truncate: false, audio: new Uint8Array([1, 2, 3, 4]) }),
      expect.objectContaining({ ...recording, truncate: true, audio: new Uint8Array(0) }),
    ];
    expect(recorded).toEqual(truncatedRecording);

    pushPacket(session.bus, "llm.delta", "assistant-turn", { text: " This late text must not be spoken." });
    pushPacket(session.bus, "llm.done", "assistant-turn", { text: "This late done must not flush TTS." });
    pushAudio(session, "assistant-turn", new Uint8Array([5, 6, 7, 8]));
    await sleep(30);

    expect(ttsText).toEqual([]);
    expect(ttsDone).toEqual([]);
    expect(recorded).toEqual(truncatedRecording);
    expect(metrics).toContain("llm.delta_ignored_after_interrupt");
    expect(metrics).toContain("llm.done_ignored_after_interrupt");
    expect(metrics).toContain("tts.audio_ignored_after_interrupt");
  });

  it("suppresses sustained bystander barge-in when a primary speaker profile is enrolled", async () => {
    const echo = synthesizeTonePcm16({ frequencyHz: ASSISTANT_ECHO_TONE_HZ, durationMs: 32 });
    const { interrupts, metrics } = await speakAfterEnrollment(BYSTANDER_SPEAKER_TONE_HZ, echo);

    expect(interrupts).toEqual([]);
    expect(metrics).toContain("interrupt.suppressed_non_primary");
  });

  it("forgets a bystander once they stop, so a later cough does not cut the agent off", async () => {
    const primary = synthesizeTonePcm16({ frequencyHz: PRIMARY_SPEAKER_TONE_HZ, durationMs: 32 });
    const bystander = synthesizeTonePcm16({ frequencyHz: BYSTANDER_SPEAKER_TONE_HZ, durationMs: 32 });
    const session = await startSession({});
    const interrupts = collectPackets(session.bus, "interrupt.tts");
    const speak = async (contextId: string, audio: Uint8Array, from: number, durationMs: number) => {
      startSpeech(session, contextId, from);
      await sleep(0);
      for (let at = 20; at < durationMs; at += 30) pushPacket(session.bus, "vad.audio", contextId, { audio }, from + at);
      pushPacket(session.bus, "vad.speech_ended", contextId, {}, from + durationMs);
      await sleep(10);
    };
    const t0 = Date.now();
    startSpeech(session, "user-1", t0);
    await sleep(0);
    for (let i = 0; i < 12; i += 1) {
      pushPacket(session.bus, "user.audio_received", "user-1", { audio: primary }, t0 + i * 20);
    }
    pushPacket(session.bus, "vad.speech_ended", "user-1", {}, t0 + 300);
    await sleep(10);
    pushAudio(session, "assistant-turn", synthesizeTonePcm16({ frequencyHz: ASSISTANT_ECHO_TONE_HZ, durationMs: 32 }));
    await sleep(10);

    await speak("user-2", bystander, t0 + 1000, 400);
    await speak("user-2", primary, t0 + 3000, 60);

    expect(interrupts).toEqual([]);
  });

  it("commits a primary-speaker barge-in composed with the G1 time gate", async () => {
    const { interrupts } = await speakAfterEnrollment(PRIMARY_SPEAKER_TONE_HZ, CHIRP);

    expect(interrupts).toEqual(ASSISTANT_INTERRUPTED);
  });

  describe("latency filler", () => {
    async function startFillerSession() {
      const session = await startSession({ latencyFillerEnabled: true });
      return { session, ttsText: collectPackets(session.bus, "tts.text"), metrics: collectMetricNames(session) };
    }

    it("enqueues filler TTS at endpoint before the first LLM token when enabled", async () => {
      const { session, ttsText, metrics } = await startFillerSession();

      completeTurn(session, "turn-1", "Can I add Biology 101?", 1000);
      await sleep(10);

      expect(ttsText).toEqual([expect.objectContaining({ kind: "tts.text", contextId: "turn-1", text: "Well," })]);
      expect(metrics).toContain("filler.started");

      pushPacket(session.bus, "llm.delta", "turn-1", { text: "You can still submit a late add petition." }, 1500);
      await sleep(10);

      expect(textsOf(ttsText)).toEqual(["Well,", "You can still submit a late add petition."]);
      expect(metrics).toContain("filler.spliced");
    });

    it("cancels filler when the user keeps talking after endpoint", async () => {
      const { session, metrics } = await startFillerSession();
      const interrupts = collectPackets(session.bus, "interrupt.tts");

      completeTurn(session, "turn-1", "I need help with", 1000);
      await sleep(10);
      startSpeech(session, "turn-1", 1100);
      await sleep(10);

      expect(interrupts).toEqual([expect.objectContaining({ kind: "interrupt.tts", contextId: "turn-1" })]);
      expect(metrics).toContain("filler.cancelled");
    });

    it("clears latency filler state on recoverable component errors", async () => {
      const { session } = await startFillerSession();

      completeTurn(session, "turn-error-clear", "hello", 1000);
      await sleep(10);
      expect(session["latencyFiller"].getState("turn-error-clear")).toBeDefined();

      session.bus.push(Route.Main, {
        kind: "llm.error",
        contextId: "turn-error-clear",
        timestampMs: 1100,
        component: "llm",
        category: ErrorCategory.NetworkTimeout,
        cause: new Error("provider down"),
        isRecoverable: true,
      });
      await sleep(10);

      expect(session["latencyFiller"].getState("turn-error-clear")).toBeUndefined();
    });

    it("splices filler into the real response without duplicating connectives", async () => {
      const { session, ttsText } = await startFillerSession();

      completeTurn(session, "turn-1", "hello", 1000);
      pushPacket(session.bus, "llm.delta", "turn-1", { text: "So the petition is still open." }, 1400);
      pushPacket(session.bus, "llm.done", "turn-1", { text: "So the petition is still open." }, 1401);
      await sleep(20);

      expect(textsOf(ttsText)).toEqual(["So,", "the petition is still open."]);
    });
  });

  describe("endpointingOwner invariant (VE-02)", () => {
    it("throws for unsupported endpointingOwner in constructor", () => {
      expect(() => createSession({ endpointingOwner: "bogus" as "provider_stt" })).toThrow(
        "Unsupported endpointingOwner: bogus",
      );
    });

    it.each([
      ["with owner unset defaults to provider STT and", {}],
      ["with provider_stt owner", { endpointingOwner: "provider_stt" } as const],
    ])("%s does not fan eos.audio but routes EOS to one user.input", async (_label, config) => {
      const session = await startSession(config);
      const eosPackets = collectPackets(session.bus, "eos.audio");
      const sttPackets = collectPackets(session.bus, "stt.audio");
      const userInputs = collectPackets(session.bus, "user.input");

      pushPacket(session.bus, "user.audio_received", "turn-stt", { audio: new Uint8Array([9, 8, 7]) });
      await sleep(20);
      expect(sttPackets).toHaveLength(1);
      expect(eosPackets).toHaveLength(0);

      completeTurn(session, "turn-stt", "from provider");
      await sleep(20);
      expect(textsOf(userInputs)).toEqual(["from provider"]);
    });

    it("allows multiple user turns with the same stable transport contextId", async () => {
      const session = await startSession({ endpointingOwner: "provider_stt" });
      const userInputs = collectPackets(session.bus, "user.input");
      const finals = collectEvents(session, "user_input_final");

      startSpeech(session, "call-stable", 1000);
      completeTurn(session, "call-stable", "first turn", 1100);
      await sleep(20);
      startSpeech(session, "call-stable", 2000);
      completeTurn(session, "call-stable", "second turn", 2100);
      await sleep(20);

      expect(textsOf(userInputs)).toEqual(["first turn", "second turn"]);
      expect(finals.map(({ turnId, text }) => ({ turnId, text }))).toEqual([
        { turnId: "call-stable", text: "first turn" },
        { turnId: "call-stable", text: "second turn" },
      ]);
    });

    it("re-arms per-turn guard state across a barge-in on a stable contextId (no stale interrupt-drop; emits interrupt.stt)", async () => {
      const session = await startSession({ endpointingOwner: "provider_stt", minInterruptionMs: 0 });
      const metrics = collectMetricNames(session);
      const sttInterrupts = collectPackets(session.bus, "interrupt.stt");

      startSpeech(session, "call-stable", 1000);
      completeTurn(session, "call-stable", "first turn", 1100);
      await sleep(20);
      pushPacket(session.bus, "interrupt.detected", "call-stable", { source: "vad" }, 1200);
      await sleep(20);
      expect(sttInterrupts.map((pkt) => pkt.contextId)).toContain("call-stable");

      startSpeech(session, "call-stable", 2000);
      completeTurn(session, "call-stable", "second turn", 2100);
      await sleep(20);
      pushPacket(session.bus, "llm.delta", "call-stable", { text: "second turn reply" }, 2200);
      await sleep(20);

      expect(metrics).not.toContain("llm.delta_ignored_after_interrupt");
    });

    it.each([
      [
        "initializes only the provider finalizer when provider_stt owns endpointing",
        "provider_stt" as const,
        { emit_eos_on_final: true, finalize_on_speech_final: true },
        0,
      ],
      [
        "forces provider EOS off while keeping STT initialized when smart_turn owns endpointing",
        "smart_turn" as const,
        { emit_eos_on_final: false, finalize_on_speech_final: false },
        1,
      ],
    ])("%s", async (_name, endpointingOwner, sttConfig, smartTurnInitializeCount) => {
      const stt = new CapturingPlugin({
        owner: "provider_stt",
        disableConfig: { emit_eos_on_final: false, finalize_on_speech_final: false },
      });
      const eos = new CapturingPlugin({ owner: "smart_turn" });
      const plugins = { stt: { emit_eos_on_final: true, finalize_on_speech_final: true } };
      await startSession({ plugins, endpointingOwner }, { stt, eos });

      expect(stt.initializeCount).toBe(1);
      expect(stt.config).toEqual(sttConfig);
      expect(eos.initializeCount).toBe(smartTurnInitializeCount);
    });

    it("throws at startup when the selected endpointing owner has multiple finalizers", async () => {
      const session = createSession({ endpointingOwner: "provider_stt" }, {
        sttA: new CapturingPlugin({ owner: "provider_stt" }),
        sttB: new CapturingPlugin({ owner: "provider_stt" }),
      });

      await expect(session.start()).rejects.toThrow(
        "endpointingOwner=provider_stt requires exactly one registered provider_stt EOS finalizer; found 2",
      );
    });

    it("drops duplicate eos.turn_complete for same contextId with eos.duplicate_dropped metric", async () => {
      const session = await startSession();
      const duplicateMetrics = collectMetricValues(session, "eos.duplicate_dropped");
      const userInputs = collectPackets(session.bus, "user.input");

      const completion = {
        kind: "eos.turn_complete",
        contextId: "turn-dup",
        timestampMs: Date.now(),
        text: "once",
        transcripts: [],
      };
      session.bus.push(Route.Main, completion);
      session.bus.push(Route.Main, completion);
      await sleep(20);

      expect(textsOf(userInputs)).toEqual(["once"]);
      expect(duplicateMetrics).toEqual([{ name: "eos.duplicate_dropped", value: "1" }]);
    });
  });
});

describe("VoiceAgentSession.prewarm", () => {
  it("calls each plugin prewarm exactly once", async () => {
    const prewarm = vi.fn(async () => {});
    const session = await startSession({}, { tts: stubPlugin({ prewarm }) });
    await session.prewarm();
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["skips plugins without prewarm", {}],
    ["does not throw when a plugin prewarm rejects", { prewarm: () => Promise.reject(new Error("warm failed")) }],
  ])("%s", async (_name, overrides) => {
    const session = await startSession({}, { tts: stubPlugin(overrides) });
    await expect(session.prewarm()).resolves.toBeUndefined();
  });
});

describe("VoiceAgentSession — handler errors must not kill the call", () => {
  it("a throwing bus handler surfaces a recoverable pipeline.error and the session stays alive", async () => {
    const session = await startSession();
    const errors = collectEvents(session, "error");
    const partials = collectEvents(session, "user_input_partial");
    session.bus.on("tts.text", () => {
      throw new Error("plugin bug: scripted batches missing");
    });

    pushPacket(session.bus, "tts.text", "turn-boom", { text: "speak this" });
    await sleep(20);
    expect(errors).toEqual([expect.objectContaining({ stage: "pipeline.error" })]);

    pushPacket(session.bus, "stt.interim", "turn-after", { text: "still alive" });
    await sleep(20);
    expect(textsOf(partials)).toEqual(["still alive"]);
  });
});

describe("VoiceAgentSession supersede + thinking-phase barge-in", () => {
  async function startWithTurnStillPlaying(text: string) {
    const session = await startSession();
    const interruptTts = collectPackets(session.bus, "interrupt.tts");
    const userInputs = collectPackets(session.bus, "user.input");
    completeTurn(session, "turn-1", text);
    await sleep(5);
    pushAudio(session, "turn-1", new Uint8Array(16000));
    await sleep(5);
    return { session, interruptTts, userInputs };
  }

  it("cancels a still-playing prior turn's TTS when a new turn completes (L1)", async () => {
    const { session, interruptTts } = await startWithTurnStillPlaying("one");

    completeTurn(session, "turn-2", "two");
    await sleep(10);

    const interrupted = interruptTts.map((pkt) => pkt.contextId);
    expect(interrupted).toContain("turn-1");
    expect(interrupted).not.toContain("turn-2");
  });

  it("honors a client interrupt during the reasoner TTFT gap, before any audio (B3)", async () => {
    const session = await startSession();
    const interruptLlm = collectPackets(session.bus, "interrupt.llm");

    completeTurn(session, "turn-think", "q");
    await sleep(5);
    session.requestClientInterrupt("turn-think");
    await sleep(10);

    expect(interruptLlm.map((pkt) => pkt.contextId)).toContain("turn-think");
  });

  describe("a caller who makes a sound while the agent speaks", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function agentSpeaking(leftMs: number, questionMs = 0) {
      const session = await startSession({}, { tts: stubPlugin({}) });
      vi.useFakeTimers();
      const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
      const interrupts = collectPackets(session.bus, "interrupt.tts");
      const inputs = collectPackets(session.bus, "user.input");
      const sound = async (contextId: string, durationMs: number) => {
        startSpeech(session, contextId);
        for (let heardMs = 0; heardMs < durationMs; heardMs += 32) {
          await wait(32);
          continueSpeech(session, contextId, Date.now());
        }
        await wait(288);
        pushPacket(session.bus, "vad.speech_ended", contextId);
        await wait(5);
      };
      if (questionMs > 0) await sound("turn-1", questionMs);
      completeTurn(session, "turn-1", "Two lattes.");
      await wait(5);
      pushAudio(session, "turn-1", new Uint8Array(32 * leftMs));
      pushPacket(session.bus, "tts.end", "turn-1");
      await wait(5);
      return {
        wait,
        sound,
        say: async (contextId: string, text: string, durationMs: number) => {
          await sound(contextId, durationMs);
          pushPacket(session.bus, "stt.result", contextId, { text, confidence: 0.98 });
          completeTurn(session, contextId, text);
          await wait(5);
        },
        stopped: () => interrupts.length > 0,
        transcript: () => session.committedTranscript().map(({ role, text }) => `${role}: ${text}`),
        asked: () => inputs.slice(1).map(({ text }) => text),
      };
    }

    it.each([64, 160, 256])("does not stop the agent with a noise of %i ms", async (durationMs) => {
      const call = await agentSpeaking(5000);
      await call.sound("turn-2", durationMs);
      await call.wait(500);

      expect(call.stopped()).toBe(false);
    });

    it.each(["uh-huh", "ඔව්", "हाँ", "ahorita"])("lets the agent go on after a short %s", async (text) => {
      const call = await agentSpeaking(5000);
      await call.say("turn-2", text, 256);

      expect(call.stopped()).toBe(false);
      expect(call.asked()).toEqual([]);
    });

    it("lets the agent go on in an app that uses one id for the whole call", async () => {
      const call = await agentSpeaking(5000, 2400);
      await call.say("turn-1", "mhm", 256);
      await call.say("turn-1", "mhm", 256);

      expect(call.stopped()).toBe(false);
      expect(call.asked()).toEqual([]);

      await call.sound("turn-1", 600);
      expect(call.stopped()).toBe(true);
    });

    it("stops the agent by talking, whatever the words", async () => {
      const call = await agentSpeaking(5000);
      await call.sound("turn-2", 600);

      expect(call.stopped()).toBe(true);
    });

    it("stops the agent by starting, pausing and going on", async () => {
      const call = await agentSpeaking(5000);
      await call.sound("turn-2", 256);
      expect(call.stopped()).toBe(false);
      await call.sound("turn-2", 256);

      expect(call.stopped()).toBe(true);
    });

    it.each(["Okay.", "Yeah.", "mm-hmm", "ඔව්"])("is answered when they say %s as the agent finishes", async (text) => {
      const call = await agentSpeaking(1200);
      await call.say("turn-2", text, 256);

      expect(call.asked()).toEqual([text]);
    });

    it("is answered with everything they said, in one go", async () => {
      const call = await agentSpeaking(5000);
      await call.say("turn-2", "Large.", 256);
      await call.wait(4500);
      await call.say("turn-3", "And a tea.", 700);
      await call.wait(5000);

      expect(call.asked()).toEqual(["Large. And a tea."]);
      expect(call.transcript()).toEqual(["user: Two lattes.", "user: Large. And a tea."]);
    });

    it("is answered after a silence when they add nothing", async () => {
      const call = await agentSpeaking(5000);
      await call.say("turn-2", "Large.", 256);
      await call.wait(4500);
      expect(call.asked()).toEqual([]);
      expect(call.transcript()).toEqual(["user: Two lattes."]);
      await call.wait(2500);

      expect(call.asked()).toEqual(["Large."]);
      expect(call.transcript()).toEqual(["user: Two lattes.", "user: Large."]);
    });

    it("is answered at once when only the words were heard", async () => {
      const call = await agentSpeaking(5000);
      await call.say("turn-2", "Large.", 0);

      expect(call.asked()).toEqual(["Large."]);
    });
  });

  it.each(["Okay, 15.", "ok මගේ ඇණවුම කොහෙද", "Okay, ¿mañana?"])(
    "answers a caller whose sound was never measured: %s",
    async (text) => {
      const { session, userInputs } = await startWithTurnStillPlaying("here is the answer");

      completeTurn(session, "turn-2", text);
      await sleep(10);

      expect(userInputs.map((pkt) => pkt.contextId)).toContain("turn-2");
    },
  );
});

describe("VoiceAgentSession observability seams", () => {
  it("localizes infrastructure, conversation, and clean turns independently", async () => {
    const session = createSession();
    const localizations = collectPackets(session.bus, "turn.localization");
    await session.start();

    pushPacket(session.bus, "vad.speech_ended", "infra-turn", {}, 0);
    completeTurn(session, "infra-turn", "hello", 0);
    pushAudio(session, "infra-turn", new Uint8Array([1, 2]), 1000);
    pushPacket(session.bus, "tts.end", "infra-turn", {}, 1001);

    const failedOutcome = { name: "outcome.failed", value: "task_failure" };
    pushBackground(session, "metric.conversation", "conversation-turn", failedOutcome, 2);
    pushPacket(session.bus, "tts.end", "conversation-turn", {}, 3);
    pushPacket(session.bus, "tts.end", "clean-turn", {}, 4);
    await sleep(30);

    expect(localizations.map((event) => [event.contextId, event.value])).toEqual([
      ["infra-turn", "infrastructure"],
      ["conversation-turn", "conversation"],
      ["clean-turn", "none"],
    ]);
    expect(localizations[1]).toMatchObject({ infrastructureBreached: false, conversationFlagged: true });
  });

  it("emits distinct backchannel and interruption acoustic signals with conversation tags", async () => {
    const exporter = new InMemoryMetricsExporter();
    const session = createSession({ metricsExporter: exporter });
    const signals = collectPackets(session.bus, "acoustic.signal");
    await session.start();

    pushAudio(session, "assistant-turn", new Uint8Array(16000), 1);
    await sleep(5);
    startSpeech(session, "backchannel-turn", 2);
    continueSpeech(session, "backchannel-turn", 200);
    completeTurn(session, "backchannel-turn", "yeah", 2);
    await sleep(5);
    pushPacket(session.bus, "interrupt.detected", "assistant-turn", { source: "vad" }, 3);
    await sleep(30);

    expect(signals.map((signal) => signal.signal)).toEqual(["backchannel", "interruption"]);
    const counters = exporter.counters.filter((counter) => counter.name.startsWith("acoustic."));
    expect(counters.map((counter) => counter.name)).toEqual(["acoustic.backchannel", "acoustic.interruption"]);
    for (const counter of counters) {
      expect(counter.tags).toMatchObject({ layer: "conversation" });
      expect(counter.tags).not.toHaveProperty("contextId");
    }
  });
});

describe("VoiceAgentSession usage metering", () => {
  it("accumulates usage.recorded across turns and emits a session.usage manifest at close", async () => {
    const session = await startSession();
    const manifests = collectEvents(session, "usage");

    pushBackground(session, "usage.recorded", "t1", { stage: "llm", inputTokens: 100, outputTokens: 40, totalTokens: 140 });
    pushBackground(session, "usage.recorded", "t2", { stage: "llm", inputTokens: 60, outputTokens: 20, totalTokens: 80 });
    await sleep(10);
    await session.close();

    expect(manifests).toHaveLength(1);
    const llm = manifests[0]?.stages.find((s) => s.stage === "llm");
    expect(llm).toEqual({ stage: "llm", inputTokens: 160, outputTokens: 60, totalTokens: 220 });
  });

  it("exports usage as counters with only low-cardinality tags (never contextId)", async () => {
    const exporter = new InMemoryMetricsExporter();
    const session = await startSession({ metricsExporter: exporter });

    const source = { stage: "llm", provider: "openai", model: "gpt-4.1-mini" } as const;
    const tokens = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    pushBackground(session, "usage.recorded", "secret-session-42", { ...source, ...tokens });
    await sleep(10);
    await session.close();

    const usageCounters = exporter.counters.filter((c) => c.name.startsWith("usage."));
    expect(usageCounters.length).toBeGreaterThan(0);
    for (const c of usageCounters) {
      expect(c.tags).toEqual({ ...source, layer: "infrastructure" });
      expect(c.tags).not.toHaveProperty("contextId");
      expect(Object.values(c.tags)).not.toContain("secret-session-42");
    }
    expect(usageCounters.find((c) => c.name === "usage.totalTokens")?.value).toBe(15);
  });

  it("strips markdown from LLM text before it reaches tts.text (wiring, not just the fn)", async () => {
    const session = await startSession();
    const ttsText = collectPackets(session.bus, "tts.text");

    pushPacket(session.bus, "llm.delta", "md-turn", {
      text: "Your **late add** deadline is on the [portal](https://x.edu).",
    });
    await sleep(10);
    await session.close();

    const spoken = textsOf(ttsText).join(" ");
    expect(spoken).toContain("Your late add deadline is on the portal.");
    expect(spoken).not.toContain("**");
    expect(spoken).not.toContain("](http");
  });

  it("emits no usage manifest when no usage was recorded", async () => {
    const session = await startSession();
    const manifests = collectEvents(session, "usage");
    await session.close();
    expect(manifests).toHaveLength(0);
  });
});

describe("user transcript accumulation across STT finals (session)", () => {
  it("committed transcript spans every final in one turn", async () => {
    const session = await startSession();
    const ctx = "ctx-session-two-finals";
    const segments = ["Does Biology 101 have a separate lab fee", "because that changes how I plan my payment."];

    startSpeech(session, ctx, 1000);
    segments.forEach((text, i) => {
      pushPacket(session.bus, "stt.interim", ctx, { text }, 1100 + i * 200);
      pushPacket(session.bus, "stt.result", ctx, { text, confidence: 0.95 }, 1200 + i * 200);
    });
    await sleep(20);

    const userText = textsOf(session.committedTranscript(ctx).filter((m) => m.role === "user")).join(" ");
    expect(userText).toContain("lab fee");
    expect(userText).toContain("payment");
  });
});
