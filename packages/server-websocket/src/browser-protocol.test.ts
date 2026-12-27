import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ErrorCategory,
  Route,
  SessionState,
  VoiceAgentSession,
  decodeSyrinxAudioEnvelope,
  encodeSyrinxAudioEnvelope,
  type SyrinxAudioEnvelopeHeader,
  type VoicePacket,
} from "@kuralle-syrinx/core";
import { StreamingPcm16Resampler, pcm16BytesToSamples, pcm16SamplesToBytes } from "@kuralle-syrinx/core/audio";
import { createBrowserOpusCodec } from "@kuralle-syrinx/media-wasm/opus";
import { BrowserProtocol, type BrowserPlayout, type BrowserProtocolOptions } from "./browser-protocol.js";
import { resolveLimits, runConnection, type ConnectionLimits } from "./connection.js";
import { InMemorySessionStore, type SessionStore } from "./session-store.js";
import { FakeSocket, observedSession, sleep, waitForCondition, type ObservedSession } from "./test-helpers.js";
import { CORE_METRICS_FIELDS } from "./turn-metrics.js";
import { collectPackets } from "@kuralle-syrinx/core/testing";

const PACED: BrowserPlayout = { mode: "paced", frameDurationMs: 20, maxQueuedMs: 60_000 };
const CLIENT: BrowserPlayout = { mode: "client" };
const PLAYOUTS: Array<[string, BrowserPlayout]> = [["paced", PACED], ["client", CLIENT]];
const opened: FakeSocket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.dispose();
});

interface BrowserOptions extends Partial<Omit<BrowserProtocolOptions, "limits">> {
  readonly limits?: Partial<ConnectionLimits>;
  readonly observed?: ObservedSession;
  readonly startupDelayMs?: number;
}

async function openBrowser({ limits: partial, observed = observedSession(), startupDelayMs, ...options }: BrowserOptions = {}) {
  const socket = new FakeSocket();
  opened.push(socket);
  const limits = resolveLimits({ keepAliveIntervalMs: 0, resumeWindowMs: 0, ...partial });
  const sessionStore: SessionStore = options.sessionStore ?? new InMemorySessionStore();
  const running = runConnection(
    { socket, limits, sessionStore, timerPrefix: "test" },
    new BrowserProtocol({
      sessionId: "browser",
      playout: PACED,
      contextId: () => "turn-0",
      inputSampleRateHz: 16000,
      outputSampleRateHz: 16000,
      ...options,
      socket,
      sessionStore,
      limits,
    }),
    async () => {
      if (startupDelayMs !== undefined) await sleep(startupDelayMs);
      return observed.session;
    },
  );
  if (startupDelayMs === undefined) await running;
  return {
    ...observed,
    socket,
    running,
    push: (route: Route, packet: Record<string, unknown>) =>
      observed.session.bus.push(route, { timestampMs: Date.now(), ...packet } as unknown as VoicePacket),
    errors: (): string[] => socket.json("error").map((message) => message.message),
    downlink: () => socket.binary().map((frame) => decodeSyrinxAudioEnvelope(frame)),
  };
}

type Browser = Awaited<ReturnType<typeof openBrowser>>;

function speak({ push }: Browser, samples: Int16Array | number, contextId = "reply", sampleRateHz = 16000): void {
  const audio = pcm16SamplesToBytes(typeof samples === "number" ? new Int16Array(samples) : samples);
  push(Route.Media, { kind: "tts.audio", contextId, audio, sampleRateHz });
}
function endSpeech({ push }: Browser, contextId = "reply"): void {
  push(Route.Main, { kind: "tts.end", contextId });
}
function pcm(...samples: number[]): Uint8Array {
  return pcm16SamplesToBytes(new Int16Array(samples));
}
function audioMessage(fields: Record<string, unknown> = {}, samples = pcm(0, 1000)): Record<string, unknown> {
  return { type: "audio", contextId: "turn-a", sampleRateHz: 16000, audio: Buffer.from(samples).toString("base64"), ...fields };
}
function envelope(header: Partial<SyrinxAudioEnvelopeHeader>, audio = pcm(0, 1000)): Uint8Array {
  return encodeSyrinxAudioEnvelope({ sampleRateHz: 16000, ...header }, audio);
}
function corrupt(offset: number, value: number): Uint8Array {
  const frame = envelope({}, new Uint8Array(640));
  frame[offset] = value;
  return frame;
}

describe("browser handshake", () => {
  it("announces the session, limits and audio formats", async () => {
    const { socket } = await openBrowser({ rawBinaryInput: true });
    expect(socket.json("ready")).toMatchObject([
      {
        sessionId: "browser",
        turnId: "turn-0",
        resumed: false,
        maxSessionDurationMs: 30 * 60_000,
        audio: {
          inputSampleRateHz: 16000,
          outputSampleRateHz: 16000,
          encoding: "opus",
          supportedInputCodecs: ["pcm_s16le", "opus"],
          channels: 1,
          targetFrameDurationMs: 20,
          binaryEnvelope: "syrinx.audio.v2",
          rawBinaryInput: true,
          maxInboundMessageBytes: 2097152,
        },
      },
    ]);
  });

  it("replays early input after ready and reports early mistakes", async () => {
    const browser = await openBrowser({ startupDelayMs: 15, rawBinaryInput: true });
    browser.socket.emit(new Uint8Array([1, 2, 3, 4]));
    browser.socket.emit(new Uint8Array([1, 2, 3]));
    await browser.running;
    await waitForCondition(() => browser.received.length === 1);
    expect(browser.received[0]).toMatchObject({ contextId: "turn-0", audio: new Uint8Array([1, 2, 3, 4]) });
    expect(browser.socket.json().map((message) => message.type)).toEqual(["ready", "error"]);
    expect(browser.errors()).toEqual(["PCM16 audio payload must contain an even number of bytes"]);
  });

  it("bounds the input it buffers before the session is ready", async () => {
    const { socket, running } = await openBrowser({ startupDelayMs: 15, limits: { maxInboundMessageBytes: 6 } });
    socket.emit(new Uint8Array(4));
    socket.emit(new Uint8Array(4));
    await running;
    expect(socket.closed).toEqual({ code: 1009, reason: "websocket pending input too large" });
  });

  it("reports a startup timeout as a session error and closes with 1011", async () => {
    const { socket, running } = await openBrowser({ startupDelayMs: 40, limits: { startupTimeoutMs: 5 } });
    await running;
    expect(socket.json("error")).toMatchObject([{ component: "session", category: "startup_timeout" }]);
    expect(socket.closed).toEqual({ code: 1011, reason: "session initialization failed" });
  });
});

describe("browser session resume", () => {
  it("keeps the session, turn, sample rate and sequence across a reconnect", async () => {
    const sessionStore = new InMemorySessionStore();
    const observed = observedSession();
    const options = { sessionStore, observed, limits: { resumeWindowMs: 200 } };
    const first = await openBrowser(options);
    first.socket.emit(audioMessage({ sampleRateHz: 48000, sequence: 5 }));
    first.socket.close(1006, "");

    const second = await openBrowser({ ...options, observed: observedSession() });
    expect(second.socket.json("ready")).toMatchObject([{ resumed: true, turnId: "turn-a" }]);
    second.socket.emit(audioMessage({ sampleRateHz: 48000, sequence: 5 }));
    second.socket.emit(audioMessage({ sampleRateHz: 44100, sequence: 6 }));
    second.socket.emit({ type: "text", text: "after reconnect", contextId: "turn-b" });
    const texts = collectPackets(observed.session.bus, "user.text_received");
    await waitForCondition(() => texts.length === 1);
    expect(texts[0]).toMatchObject({ contextId: "turn-b", text: "after reconnect" });
    expect(second.errors()).toEqual([
      "Websocket audio sequence must increase monotonically: 5 -> 5",
      "Websocket audio sampleRateHz changed within context turn-a: 48000 -> 44100",
    ]);
  });

  it("closes the session once the resume window passes", async () => {
    const { socket, session } = await openBrowser({ limits: { resumeWindowMs: 10 } });
    socket.close(1006, "");
    expect(session.state).not.toBe(SessionState.Closed);
    await waitForCondition(() => session.state === SessionState.Closed);
  });

  it("ends a session that outlives its maximum duration without a resume window", async () => {
    const { socket, session } = await openBrowser({ limits: { maxSessionDurationMs: 10, resumeWindowMs: 60_000 } });
    await waitForCondition(() => session.state === SessionState.Closed);
    expect(socket.closed).toEqual({ code: 1000, reason: "websocket max session duration exceeded" });
  });
});

describe("browser uplink", () => {
  it.each([
    ["JSON", (samples: Uint8Array) => [audioMessage({ sampleRateHz: 48000 }, samples)]],
    ["enveloped", (samples: Uint8Array) => [
      { type: "turn_change", turnId: "turn-a", turnEpoch: 2 },
      envelope({ sampleRateHz: 48000, turnEpoch: 2 }, samples),
    ]],
  ])("resamples %s audio to the engine rate under the announced turn", async (_kind, frames) => {
    const { socket, session, received } = await openBrowser();
    const turns = collectPackets(session.bus, "turn.change");
    const samples = new Int16Array([0, 3000, 6000, 9000, 12000, 15000]);
    for (const frame of frames(pcm16SamplesToBytes(samples))) socket.emit(frame);
    await waitForCondition(() => received.length === 1 && turns.length === 1);
    expect(received[0]!.contextId).toBe("turn-a");
    expect(received[0]!.audio).toEqual(pcm16SamplesToBytes(new StreamingPcm16Resampler(48000, 16000).process(samples)));
    expect(turns[0]).toMatchObject({ contextId: "turn-a", previousContextId: "turn-0" });
  });

  it("keeps epoch 0 frames on the current turn", async () => {
    const { socket, received, errors } = await openBrowser();
    socket.emit({ type: "turn_change", turnId: "turn-a", turnEpoch: 2 });
    socket.emit(envelope({ sequence: 1, turnEpoch: 2 }));
    socket.emit(envelope({ sequence: 2 }));
    await waitForCondition(() => received.length === 2);
    expect(received.map((packet) => packet.contextId)).toEqual(["turn-a", "turn-a"]);
    expect(errors()).toEqual([]);
  });

  it("opens a new turn for a client that never names its turns", async () => {
    let opened = 0;
    const { socket, received, session, push } = await openBrowser({ contextId: () => `turn-${opened++}` });
    const turns = collectPackets(session.bus, "turn.change");
    socket.emit(audioMessage({ contextId: undefined }));
    socket.emit(envelope({ turnEpoch: 0 }));
    await waitForCondition(() => received.length === 2);
    push(Route.Main, { kind: "eos.turn_complete", contextId: "turn-0", text: "Hi.", transcripts: [] });
    await sleep(10);
    socket.emit(audioMessage({ contextId: undefined }));
    socket.emit(envelope({ turnEpoch: 0 }));
    await waitForCondition(() => received.length === 4 && turns.length > 0);
    expect(received.map((packet) => packet.contextId)).toEqual(["turn-0", "turn-0", "turn-1", "turn-1"]);
    expect(turns).toEqual([expect.objectContaining({ contextId: "turn-1", previousContextId: "turn-0" })]);
  });

  it("allows different sample rates on different turns and records sequence gaps", async () => {
    const { socket, received, metrics } = await openBrowser();
    socket.emit(audioMessage({ sampleRateHz: 48000, sequence: 1 }));
    socket.emit(audioMessage({ sampleRateHz: 44100, sequence: 4, contextId: "turn-b" }));
    await waitForCondition(() => metrics.length > 0);
    expect(received.map((packet) => packet.contextId)).toEqual(["turn-a", "turn-b"]);
    expect(metrics).toContainEqual(
      expect.objectContaining({
        contextId: "turn-b",
        name: "websocket.audio_sequence_gap",
        value: JSON.stringify({ expected: 2, actual: 4, missed: 2 }),
      }),
    );
  });

  it.each<[string, unknown[], string]>([
    ["raw binary audio by default", [new Uint8Array(4)], "Raw binary websocket audio is disabled; use syrinx.audio.v2 or JSON audio frames"],
    ["a non-object message", ["null"], "Websocket JSON message must be an object"],
    ["non-string text", [{ type: "text", text: 42 }], "Websocket JSON text must be a non-empty string"],
    ["a non-string context", [audioMessage({ contextId: 123 })], "Websocket JSON contextId must be a non-empty string"],
    ["invalid base64", [audioMessage({ audio: "not base64" })], "audio must be valid base64"],
    ["a missing sample rate", [audioMessage({ sampleRateHz: undefined })], "JSON websocket audio sampleRateHz must be a positive integer"],
    ["an unknown sample-rate code", [corrupt(5, 9)], "Unsupported Syrinx binary audio sampleRateHz code: 9"],
    ["a wrong duration", [corrupt(6, 200)], "Syrinx binary audio envelope durationMs does not match payload and sampleRateHz"],
    ["an unannounced turn", [envelope({ turnEpoch: 40 })], "Websocket audio turnEpoch 40 was never announced with turn_change"],
    ["playout progress without a position", [{ type: "playout_progress" }], "playout_progress.playedOutMs must be a non-negative number"],
    ["an unknown message", [{ type: "surprise" }], "Unsupported client message type"],
  ])("rejects %s without forwarding it", async (_case, frames, message) => {
    const { socket, received, errors } = await openBrowser();
    for (const frame of frames) socket.emit(frame);
    await sleep(5);
    expect(errors()).toEqual([message]);
    expect(socket.json("error")).toMatchObject([{ component: "transport", category: "invalid_input" }]);
    expect(received).toEqual([]);
  });

  it.each<[string, unknown, unknown, string]>([
    ["JSON rate change", audioMessage({ sampleRateHz: 48000 }), audioMessage({ sampleRateHz: 44100 }), "changed within context turn-a: 48000 -> 44100"],
    ["JSON duplicate", audioMessage({ sequence: 2 }), audioMessage({ sequence: 2 }), "must increase monotonically: 2 -> 2"],
    ["envelope rate change", envelope({ sampleRateHz: 48000 }), envelope({ sampleRateHz: 44100 }), "changed within context turn-0: 48000 -> 44100"],
    ["envelope regression", envelope({ sequence: 5 }), envelope({ sequence: 4 }), "must increase monotonically: 5 -> 4"],
  ])("forwards the first frame but not a %s", async (_case, good, bad, message) => {
    const { socket, received, errors } = await openBrowser();
    socket.emit(good);
    socket.emit(bad);
    await sleep(10);
    expect(received).toHaveLength(1);
    expect(errors()).toEqual([expect.stringContaining(message)]);
  });

  it("closes an oversized message with 1009 before decoding", async () => {
    const { socket, received } = await openBrowser({ limits: { maxInboundMessageBytes: 4 } });
    socket.emit(new Uint8Array(6));
    expect(socket.closed).toEqual({ code: 1009, reason: "websocket message too large" });
    expect(received).toEqual([]);
  });
});

describe("browser session events", () => {
  const spoken = { kind: "eos.turn_complete", contextId: "t", text: "I need help.", transcripts: [] };
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["speech start", { kind: "vad.speech_started", contextId: "t", confidence: 0.9 }, { type: "speech_started", turnId: "t" }],
    ["speech end", { kind: "vad.speech_ended", contextId: "t" }, { type: "speech_ended", turnId: "t" }],
    ["the semantic turn commit", spoken, { type: "turn_complete", turnId: "t", transcript: "I need help." }],
    ["a reasoner client message", { kind: "llm.client_message", contextId: "t", payload: { card: "invoice" } }, { type: "client_message", turnId: "t", payload: { card: "invoice" } }],
  ])("forwards %s", async (_case, packet, message) => {
    const { socket, push } = await openBrowser();
    push(Route.Main, packet);
    await waitForCondition(() => socket.json(message.type as string).length > 0);
    expect(socket.json(message.type as string)[0]).toEqual(message);
  });

  it("announces speech end before a final transcript that arrives without a VAD end", async () => {
    const { socket, push } = await openBrowser();
    push(Route.Main, { kind: "stt.result", contextId: "t", text: "hello", confidence: 0.9 });
    await waitForCondition(() => socket.json("stt_output").length === 1);
    expect(socket.json().map((message) => message.type).slice(1, 3)).toEqual(["speech_ended", "stt_output"]);
  });

  it("surfaces a slow tool call's lifecycle, and its failure on barge-in", async () => {
    const observed = { ...observedSession(), session: new VoiceAgentSession({ plugins: {}, delayCueAfterMs: 15 }) };
    const { socket, push } = await openBrowser({ observed });
    const call = (toolId: string) =>
      push(Route.Main, { kind: "llm.tool_call", contextId: toolId, toolId, toolName: "lookup", toolArgs: {} });
    const phases = (toolId: string) => socket.json().filter((message) => message.toolId === toolId);
    const cue = { turnId: "t1", toolId: "t1", toolName: "lookup" };
    call("t1");
    await waitForCondition(() => phases("t1").length === 2);
    push(Route.Main, { kind: "llm.tool_result", contextId: "t1", toolId: "t1", toolName: "lookup", result: "ok" });
    await waitForCondition(() => phases("t1").length === 3);
    expect(phases("t1")).toEqual([
      { type: "tool_call_started", ...cue },
      { type: "tool_call_delayed", ...cue, afterMs: 15 },
      { type: "tool_call_complete", ...cue },
    ]);
    call("t2");
    await waitForCondition(() => phases("t2").length === 1);
    push(Route.Critical, { kind: "interrupt.detected", contextId: "t2", source: "vad" });
    await waitForCondition(() => phases("t2").some((message) => message.type === "tool_call_failed"));
  });
});

describe.each(PLAYOUTS)("browser downlink with %s playout", (mode, playout) => {
  it("streams numbered, described envelopes and then ends the reply", async () => {
    const browser = await openBrowser({ playout, browserOpusDownlink: false });
    speak(browser, 640);
    speak(browser, 320);
    endSpeech(browser);
    await waitForCondition(() => browser.socket.json("tts_end").length === 1);
    const frames = browser.downlink();
    const chunks = browser.socket.json("tts_chunk");
    expect(frames.map(({ header }) => header.sequence)).toEqual(frames.map((_frame, index) => index + 1));
    expect(chunks.map((chunk) => chunk.sequence)).toEqual(frames.map(({ header }) => header.sequence));
    expect(frames.reduce((total, { audio }) => total + audio.byteLength, 0)).toBe(1920);
    expect(chunks[0]).toMatchObject({ turnId: "reply", encoding: "pcm_s16le", sampleRateHz: 16000, channels: 1 });
    expect(browser.socket.json("tts_end")).toEqual([{ type: "tts_end", turnId: "reply" }]);
  });

  it.each([
    ["the engine interrupts", ({ push }: Browser) => push(Route.Critical, { kind: "interrupt.tts", contextId: "reply" })],
    ["voice activity barges in", ({ push }: Browser) => push(Route.Critical, { kind: "interrupt.detected", contextId: "reply", source: "vad" })],
    ["the client interrupts", ({ socket }: Browser) => socket.emit({ type: "client_interrupt", assistantContextId: "reply" })],
  ])("clears playback and drops late audio when %s", async (_case, interrupt) => {
    const browser = await openBrowser({ playout });
    speak(browser, 3200);
    await sleep(5);
    interrupt(browser);
    await waitForCondition(() => browser.socket.json("agent_interrupted").length === 1);
    const sent = browser.socket.binary().length;
    speak(browser, 320);
    endSpeech(browser);
    await sleep(40);
    expect(browser.socket.json("audio_clear")).toEqual([{ type: "audio_clear", turnId: "reply", reason: "barge_in" }]);
    expect(browser.socket.json("agent_interrupted")).toMatchObject([{ turnId: "reply", reason: "barge_in" }]);
    expect(browser.socket.binary()).toHaveLength(sent);
    expect(browser.socket.json("tts_end")).toEqual([]);
  });

  it("closes a slow consumer with 1013 instead of buffering", async () => {
    const browser = await openBrowser({ playout, limits: { maxBufferedAmountBytes: 4096 } });
    browser.socket.bufferedAmount = 4097;
    speak(browser, 640);
    endSpeech(browser);
    await waitForCondition(() => browser.socket.closed !== null);
    expect(browser.socket.closed).toEqual({ code: 1013, reason: "websocket send buffer exceeded" });
    expect(browser.socket.binary()).toEqual([]);
  });

  it("mixes the background bed on the wire but not into the engine's audio", async () => {
    const browser = await openBrowser({
      playout,
      browserOpusDownlink: false,
      backgroundAudio: {
        ambient: { pcm: new Int16Array(160).fill(2000), sampleRateHz: 16000, gain: 0.5 },
        duckWhileSpeaking: 0.5,
        fadeMs: 0,
      },
    });
    const clean: Uint8Array[] = [];
    browser.session.bus.on("tts.audio", ({ audio }) => void clean.push(audio));
    speak(browser, 4);
    await waitForCondition(() => browser.socket.binary().length === 1);
    expect(browser.downlink()[0]!.audio).toEqual(pcm(500, 500, 500, 500));
    expect(clean).toEqual([pcm(0, 0, 0, 0)]);
  });

  it("reports turn metrics once the reply has played out", async () => {
    const browser = await openBrowser({ playout });
    const at = Date.now();
    const turn = { contextId: "reply" };
    browser.push(Route.Main, { ...turn, kind: "vad.speech_ended", timestampMs: at });
    browser.push(Route.Main, { ...turn, kind: "stt.result", timestampMs: at + 200, text: "hello", confidence: 0.95 });
    browser.push(Route.Main, { ...turn, kind: "llm.delta", timestampMs: at + 500, text: "hi there." });
    await sleep(10);
    browser.push(Route.Media, { ...turn, kind: "tts.audio", timestampMs: at + 700, audio: new Uint8Array(1280), sampleRateHz: 16000 });
    await sleep(5);
    if (mode === "client") {
      browser.socket.emit({ type: "playout_progress", contextId: "reply", playedOutMs: 40 });
      browser.socket.emit({ type: "playout_progress", contextId: "reply", playedOutMs: 40, complete: true });
    } else {
      browser.push(Route.Main, { ...turn, kind: "tts.end", timestampMs: at + 710 });
    }
    await waitForCondition(() => browser.socket.json("metrics").length === 1);
    const [metrics] = browser.socket.json("metrics");
    expect(metrics).toMatchObject({ turnId: "reply", correlationId: "reply", llmTtftMs: 500, ttsTtfbMs: 200 });
    expect(metrics.firstAudioPlayedMs).toBeGreaterThan(0);
    expect(metrics.lastAudioPlayedMs).toBeGreaterThan(0);
    for (const field of CORE_METRICS_FIELDS) expect(metrics).toHaveProperty(field);
  });

  it("records audio produced after the socket is gone without throwing", async () => {
    const browser = await openBrowser({ playout, limits: { resumeWindowMs: 1000 } });
    browser.socket.isOpen = false;
    speak(browser, 16);
    await sleep(10);
    expect(browser.socket.binary()).toEqual([]);
    expect(browser.metrics.some((metric) => metric.name === "websocket.send_after_close")).toBe(mode === "paced");
  });
});

describe("reasoner failures", () => {
  it.each([
    [402, ErrorCategory.ResourceExhausted, false],
    [429, ErrorCategory.RateLimit, true],
  ])("tells the client when the model provider refuses a turn with %i", async (statusCode, category, isRecoverable) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const browser = await openBrowser();
    const cause = Object.assign(new Error("credit_balance_exhausted: no credit remaining"), { statusCode });
    browser.push(Route.Critical, { kind: "llm.error", contextId: "turn-0", component: "llm", category, cause, isRecoverable });
    await waitForCondition(() => browser.socket.json("error").length === 1);
    expect(browser.socket.json("error")).toEqual([
      { type: "error", component: "llm.error", category, message: cause.message },
    ]);
    expect(logged.mock.calls.flat().join(" ")).toContain(cause.message);
    logged.mockRestore();
  });
});

describe("paced playout", () => {
  it("delivers audio over time, reporting progress up to exactly what played", async () => {
    const browser = await openBrowser();
    const progress = collectPackets(browser.session.bus, "tts.playout_progress");
    speak(browser, 2560);
    endSpeech(browser);
    await waitForCondition(() => browser.socket.binary().length > 0);
    expect(browser.socket.binary().length).toBeLessThan(5);
    await waitForCondition(() => progress.at(-1)?.complete === true);
    expect(progress.at(-1)).toMatchObject({ contextId: "reply", playedOutMs: browser.downlink().length * 20 });
    expect(browser.downlink().length).toBeGreaterThanOrEqual(8);
  });

  it("honours the frame duration and drops what exceeds the queue bound", async () => {
    const playout = { ...PACED, frameDurationMs: 40, maxQueuedMs: 100 };
    const browser = await openBrowser({ playout, browserOpusDownlink: false });
    speak(browser, 16000);
    await waitForCondition(() => browser.metrics.some((metric) => metric.name === "browser.overflow_playout_cleared_ms"));
    await sleep(150);
    expect(browser.downlink().length).toBeLessThanOrEqual(3);
    expect(browser.downlink()[0]!.header.durationMs).toBe(40);
    expect(browser.socket.isOpen).toBe(true);
  });

  it("refuses a single frame larger than the send buffer", async () => {
    const browser = await openBrowser({
      playout: { ...PACED, frameDurationMs: 300 },
      browserOpusDownlink: false,
      limits: { maxBufferedAmountBytes: 4096 },
    });
    speak(browser, 4800);
    await waitForCondition(() => browser.socket.closed !== null);
    expect(browser.socket.closed?.code).toBe(1013);
    expect(browser.socket.binary()).toEqual([]);
  });

  it("sends bare PCM when the envelope is disabled", async () => {
    const browser = await openBrowser({ binaryAudioEnvelope: false });
    expect(browser.socket.json("ready")[0].audio.binaryEnvelope).toBeUndefined();
    speak(browser, new Int16Array([1, 2]));
    await waitForCondition(() => browser.socket.binary().length === 1);
    expect(browser.socket.binary()[0]).toEqual(pcm(1, 2));
  });

  it("falls back to PCM when the client cannot decode opus", async () => {
    const browser = await openBrowser();
    browser.socket.emit({ type: "codec_capability", downlinkEncoding: "pcm_s16le" });
    speak(browser, 320);
    await waitForCondition(() => browser.downlink().length === 1);
    expect(browser.downlink()[0]).toMatchObject({ header: { encoding: "pcm_s16le", sampleRateHz: 16000, durationMs: 20 } });
    expect(browser.downlink()[0]!.audio).toHaveLength(640);
  });
});

describe("client playout", () => {
  it("maps client playout reports onto the bus", async () => {
    const { socket, session } = await openBrowser({ playout: CLIENT });
    const progress = collectPackets(session.bus, "tts.playout_progress");
    socket.emit({ type: "playout_progress", contextId: "reply", playedOutMs: 1280 });
    socket.emit({ type: "playout_progress", contextId: "reply", playedOutMs: 2400, complete: true });
    await waitForCondition(() => progress.length === 2);
    expect(progress).toMatchObject([
      { contextId: "reply", playedOutMs: 1280, complete: false },
      { contextId: "reply", playedOutMs: 2400, complete: true },
    ]);
  });

  it("records an unmeasured turn rather than sending zero-filled metrics", async () => {
    const browser = await openBrowser({ playout: CLIENT });
    browser.push(Route.Main, { kind: "llm.delta", contextId: "reply", text: "hi" });
    speak(browser, 640);
    endSpeech(browser);
    await waitForCondition(() => browser.metrics.some((metric) => metric.name === "metrics.unmeasured_turn"));
    expect(browser.socket.json("metrics")).toEqual([]);
  });
});

describe("browser opus", () => {
  function tone(frequencyHz: number, sampleRateHz: number, seconds: number): Int16Array {
    return Int16Array.from({ length: sampleRateHz * seconds }, (_, i) =>
      Math.round(12_000 * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRateHz)),
    );
  }
  function amplitudeAt(samples: Int16Array, frequencyHz: number, sampleRateHz: number): number {
    let re = 0;
    let im = 0;
    samples.forEach((sample, i) => {
      re += sample * Math.cos((2 * Math.PI * frequencyHz * i) / sampleRateHz);
      im += sample * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRateHz);
    });
    return (2 * Math.hypot(re, im)) / samples.length;
  }
  const join = (chunks: readonly Int16Array[]): Int16Array => Int16Array.from(chunks.flatMap((chunk) => [...chunk]));
  const negotiate = ({ socket }: Browser, audioMode?: string): void =>
    socket.emit({ type: "codec_capability", downlinkEncoding: "opus", audioMode });

  it.each(["speech", "music"] as const)("decodes a %s uplink into engine PCM16", async (mode) => {
    const { socket, received, errors } = await openBrowser();
    const client = createBrowserOpusCodec({ mode });
    client.encodePcm16Frame(tone(440, 48_000, 1)).forEach((packet, i) => {
      socket.emit(envelope({ sampleRateHz: 48_000, encoding: "opus", sequence: i + 1, durationMs: 20, audioMode: mode }, packet));
    });
    client.close();
    await waitForCondition(() => received.length === 50);
    expect(errors()).toEqual([]);
    const heard = amplitudeAt(join(received.map((pkt) => pcm16BytesToSamples(pkt.audio))).subarray(3_200, 12_800), 440, 16_000);
    expect(heard).toBeGreaterThan(10_000);
    expect(heard).toBeLessThan(14_000);
  });

  it.each([
    ["speech", undefined, 440],
    ["music", "music", 9_000],
  ] as const)("sends 48 kHz %s opus once the client asks for it", async (mode, requested, hz) => {
    const browser = await openBrowser({ playout: CLIENT });
    negotiate(browser, requested);
    speak(browser, tone(hz, 24_000, 1), "reply", 24_000);
    endSpeech(browser);
    await waitForCondition(() => browser.socket.json("tts_end").length === 1);
    const frames = browser.downlink();
    expect(frames.length).toBeGreaterThanOrEqual(50);
    for (const { header } of frames) {
      expect(header).toMatchObject({ encoding: "opus", sampleRateHz: 48_000, durationMs: 20, audioMode: mode });
    }
    const client = createBrowserOpusCodec({ mode });
    const heard = join(frames.map(({ audio }) => client.decodeOpusFrame(audio)));
    client.close();
    expect(amplitudeAt(heard.subarray(9_600, 38_400), hz, 48_000)).toBeGreaterThan(8_000);
  });

  it("spends more bits on music than on speech", async () => {
    const bytes = async (audioMode: "speech" | "music"): Promise<number> => {
      const browser = await openBrowser({ playout: CLIENT, audioMode });
      negotiate(browser);
      speak(browser, Int16Array.from({ length: 24_000 }, (_, i) => ((i * 7_919) % 8_191) - 4_095), "reply", 24_000);
      endSpeech(browser);
      await waitForCondition(() => browser.socket.json("tts_end").length === 1);
      return browser.downlink().reduce((sum, { audio }) => sum + audio.byteLength, 0);
    };
    expect(await bytes("music")).toBeGreaterThan(2 * (await bytes("speech")));
  });

  it("holds a partial frame until the utterance ends, then pads it out", async () => {
    const browser = await openBrowser({ playout: CLIENT });
    negotiate(browser);
    speak(browser, 240, "reply", 24_000);
    await sleep(5);
    expect(browser.downlink()).toEqual([]);
    endSpeech(browser);
    await waitForCondition(() => browser.downlink().length === 1);
  });

  it.each([
    ["the client never asks for opus", {}, false],
    ["the host turns opus off", { browserOpusDownlink: false }, true],
  ])("keeps client-paced audio PCM16 at the source rate when %s", async (_case, options, asks) => {
    const browser = await openBrowser({ playout: CLIENT, ...options });
    if (asks) negotiate(browser);
    const audio = tone(440, 24_000, 0.02);
    speak(browser, audio, "reply", 24_000);
    await waitForCondition(() => browser.downlink().length === 1);
    expect(browser.downlink()).toMatchObject([{ header: { encoding: "pcm_s16le", sampleRateHz: 24_000 } }]);
    expect(browser.downlink()[0]!.audio).toEqual(pcm16SamplesToBytes(audio));
  });

  it("reports a corrupt packet and an unknown audio mode without dropping the session", async () => {
    const browser = await openBrowser();
    browser.socket.emit(envelope({ sampleRateHz: 48_000, encoding: "opus", durationMs: 20 }, new Uint8Array(3).fill(255)));
    negotiate(browser, "stadium");
    expect(browser.errors()).toHaveLength(2);
    expect(browser.socket.isOpen).toBe(true);
  });
});
