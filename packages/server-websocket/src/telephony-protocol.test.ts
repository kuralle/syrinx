import { afterEach, describe, expect, it } from "vitest";
import { Route, SessionState, callTransfer, dtmfSend, sessionDisconnect, type VoiceAgentSession } from "@kuralle-syrinx/core";
import {
  StreamingPcm16Resampler,
  createG722EncoderState,
  decodeALawToPcm16,
  decodeMuLawToPcm16,
  encodeG722,
  encodePcm16ToALaw,
  encodePcm16ToMuLaw,
  pcm16BytesToSamples,
  pcm16SamplesToBytes,
} from "@kuralle-syrinx/core/audio";
import { createBrowserOpusCodec } from "@kuralle-syrinx/media-wasm/opus";
import { resolveLimits, runConnection, type ConnectionLimits, type ConnectionProtocol } from "./connection.js";
import { InMemorySessionStore } from "./session-store.js";
import { SmartPbxProtocol } from "./smartpbx-protocol.js";
import { validateTelnyxStart } from "./telnyx-codec.js";
import { TelnyxProtocol } from "./telnyx-protocol.js";
import { FakeSocket, observedSession, sleep, telnyxStart, twilioStart, waitForCondition } from "./test-helpers.js";
import { TwilioProtocol } from "./twilio-protocol.js";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

type Message = Record<string, unknown>;
interface MediaOptions {
  readonly chunk?: number;
  readonly timestamp?: number;
  readonly sequence?: number;
}
interface Carrier {
  readonly label: "twilio" | "telnyx" | "smartpbx";
  readonly name: string;
  readonly contextId: string;
  readonly identity: Message;
  readonly sequenceField: string;
  readonly create: (options: any) => ConnectionProtocol;
  readonly start: (encoding?: string, sampleRate?: number) => Message;
  readonly unsupported: { readonly start: Message; readonly error: string };
}

const smartPbxStart = (encoding = "g711_ulaw", sampleRate = 8000): Message => ({
  event: "start",
  start: { callId: "call1", accountId: "acct1", mediaFormat: { encoding, sampleRate } },
});

const TWILIO: Carrier = {
  label: "twilio",
  name: "Twilio",
  contextId: "twilio-CA1",
  identity: { streamSid: "MZ1" },
  sequenceField: "sequenceNumber",
  create: (options) => new TwilioProtocol(options),
  start: twilioStart,
  unsupported: { start: twilioStart(undefined, 16000), error: "Unsupported Twilio sample rate: 16000" },
};
const TELNYX: Carrier = {
  label: "telnyx",
  name: "Telnyx",
  contextId: "telnyx-cc1",
  identity: {},
  sequenceField: "sequence_number",
  create: (options) => new TelnyxProtocol(options),
  start: telnyxStart,
  unsupported: { start: telnyxStart("OPUS"), error: "Unsupported Telnyx" },
};
const SMARTPBX: Carrier = {
  label: "smartpbx",
  name: "SmartPBX",
  contextId: "smartpbx-call1",
  identity: { callId: "call1", accountId: "acct1" },
  sequenceField: "sequence",
  create: (options) => new SmartPbxProtocol(options),
  start: smartPbxStart,
  unsupported: { start: smartPbxStart("opus", 16000), error: "Unsupported SmartPBX opus sample rate: 16000" },
};
const CARRIERS = [TWILIO, TELNYX, SMARTPBX];
const MARKING_CARRIERS = [TWILIO, TELNYX];

const ULAW = encodePcm16ToMuLaw(new Int16Array([0, 1000, -1000, 3000]));
const opened: FakeSocket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.dispose();
});

interface CallOptions extends Record<string, unknown> {
  readonly limits?: Partial<ConnectionLimits>;
  readonly start?: Message | null;
  readonly startupDelayMs?: number;
}

async function openCall(carrier: Carrier, { limits, start = carrier.start(), startupDelayMs, ...options }: CallOptions = {}) {
  const socket = new FakeSocket();
  opened.push(socket);
  const observed = observedSession();
  const resolved = resolveLimits({ keepAliveIntervalMs: 0, resumeWindowMs: 0, ...limits });
  const running = runConnection(
    { socket, limits: resolved, sessionStore: new InMemorySessionStore(), timerPrefix: "test" },
    carrier.create({
      socket,
      sessionId: "session",
      maxBufferedAmountBytes: resolved.maxBufferedAmountBytes,
      engineSampleRateHz: 16000,
      outboundFrameDurationMs: 20,
      maxQueuedOutputAudioMs: 30_000,
      ...options,
    }),
    async () => {
      if (startupDelayMs !== undefined) await sleep(startupDelayMs);
      return observed.session;
    },
  );
  if (startupDelayMs === undefined) await running;
  if (start) socket.emit(start);
  const media = (wire: Uint8Array = ULAW, { chunk, timestamp, sequence }: MediaOptions = {}): void =>
    socket.emit({
      event: "media",
      ...(sequence === undefined ? {} : { [carrier.sequenceField]: String(sequence) }),
      media: {
        payload: Buffer.from(wire).toString("base64"),
        ...(chunk === undefined ? {} : { chunk: String(chunk) }),
        ...(timestamp === undefined ? {} : { timestamp: String(timestamp) }),
      },
    });
  const metric = (name: string): string | undefined => observed.metrics.find((entry) => entry.name === name)?.value;
  return { ...observed, socket, running, media, metric };
}

function speak(session: VoiceAgentSession, contextId: string, samples: Int16Array | number, sampleRateHz = 16000): void {
  pushPacket(session.bus, "tts.audio", contextId, {
    audio: pcm16SamplesToBytes(typeof samples === "number" ? new Int16Array(samples) : samples),
    sampleRateHz,
  });
}
function endSpeech(session: VoiceAgentSession, contextId: string): void {
  pushPacket(session.bus, "tts.end", contextId);
}
function interrupt(session: VoiceAgentSession, contextId: string): void {
  pushPacket(session.bus, "interrupt.tts", contextId);
}
function payloads(socket: FakeSocket): Buffer[] {
  return socket.json("media").map((message) => Buffer.from(message.media.payload, "base64"));
}
function bigEndian(samples: Int16Array): Uint8Array {
  return Buffer.from(pcm16SamplesToBytes(samples)).swap16();
}
function gap(expected: number, actual: number): string {
  return JSON.stringify({ expected, actual, missed: actual - expected });
}

describe.each(CARRIERS)("$name call", (carrier) => {
  const { label, name, contextId } = carrier;

  it("decodes mu-law into engine PCM16 under a context stable for the call", async () => {
    const { received, media } = await openCall(carrier);
    media();
    await waitForCondition(() => received.length === 1);
    expect(received[0]!.contextId).toBe(contextId);
    expect(received[0]!.audio).toEqual(
      pcm16SamplesToBytes(new StreamingPcm16Resampler(8000, 16000).process(decodeMuLawToPcm16(ULAW))),
    );
  });

  it("uses the caller's context id when one is supplied", async () => {
    const { received, media } = await openCall(carrier, { contextId: () => "custom" });
    media();
    await waitForCondition(() => received.length === 1);
    expect(received[0]!.contextId).toBe("custom");
  });

  it("rotates the uplink context after each completed turn", async () => {
    const { session, received, media } = await openCall(carrier);
    media();
    pushPacket(session.bus, "eos.turn_complete", contextId, { text: "first turn", transcripts: [] });
    await sleep(10);
    media();
    await waitForCondition(() => received.length === 2);
    expect(received.map((packet) => packet.contextId)).toEqual([contextId, `${contextId}-t1`]);
  });

  it("buffers start and media that arrive before the session is ready", async () => {
    const { received, media, running } = await openCall(carrier, { startupDelayMs: 20 });
    media();
    await running;
    await waitForCondition(() => received.length === 1);
    expect(received[0]!.contextId).toBe(contextId);
  });

  it("closes with 1011 when startup exceeds its deadline", async () => {
    const { socket, running } = await openCall(carrier, { startupDelayMs: 40, limits: { startupTimeoutMs: 5 } });
    await running;
    expect(JSON.stringify(socket.json().at(-1))).toContain("startup exceeded 5ms");
    expect(socket.closed).toEqual({ code: 1011, reason: "session initialization failed" });
  });

  it.each([
    ["an unsupported media format", null, carrier.unsupported.start, carrier.unsupported.error],
    ["malformed base64", carrier.start(), { event: "media", media: { payload: "not base64" } }, "media.payload must be valid base64"],
    ["a non-object media envelope", carrier.start(), { event: "media", media: "nope" }, `${name} media must be a JSON object`],
    ["media before start", null, { event: "media", media: { payload: "AAAA" } }, `${name} media event received before a valid start event`],
    ["an unknown event", carrier.start(), { event: "surprise" }, "event: surprise"],
  ])("reports %s without forwarding audio", async (_case, start, message, error) => {
    const { socket, received } = await openCall(carrier, { start });
    socket.emit(message);
    await sleep(5);
    const [reported] = socket.json(label === "telnyx" ? "error" : "syrinx_error");
    expect(reported).toMatchObject(
      label === "telnyx"
        ? { payload: { code: 100003, detail: expect.stringContaining(error) } }
        : { error: { component: "transport", category: "invalid_input", message: expect.stringContaining(error) } },
    );
    expect(received).toEqual([]);
    expect(socket.isOpen).toBe(true);
  });

  it("treats the carrier's hangup as terminal and closes the session", async () => {
    const { socket, session, received, media } = await openCall(carrier);
    socket.emit({ event: label === "smartpbx" ? "hangup" : "stop" });
    media();
    speak(session, contextId, 320);
    await waitForCondition(() => session.state === SessionState.Closed);
    expect(received).toEqual([]);
    expect(socket.json()).toEqual([]);
  });

  it("cancels queued playout on hangup even while a consumer is blocked", async () => {
    const { socket, session, media, metric, recording } = await openCall(carrier, { outboundFrameDurationMs: 250 });
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    let waiting = false;
    session.bus.on("user.audio_received", async () => {
      waiting = true;
      await blocked;
    }, { concurrent: true });
    speak(session, contextId, 16000);
    await waitForCondition(() => socket.json("media").length === 1);
    media();
    await waitForCondition(() => waiting);
    socket.emit({ event: "stop" });
    await waitForCondition(() => metric(`${label}.stop_playout_cleared_ms`) !== undefined);
    release();
    expect(metric(`${label}.stop_playout_cleared_ms`)).toMatch(/^[1-9]\d*$/);
    expect(recording).toContainEqual(expect.objectContaining({ contextId, truncate: true }));
    expect(socket.json("media")).toHaveLength(1);
    expect(socket.json("mark")).toEqual([]);
  });

  it("truncates queued playout when the socket drops without a hangup", async () => {
    const { socket, session, metric, recording } = await openCall(carrier, { outboundFrameDurationMs: 250 });
    speak(session, contextId, 16000);
    await waitForCondition(() => socket.json("media").length === 1);
    socket.close(1006, "");
    await waitForCondition(() => metric(`${label}.disconnect_playout_cleared_ms`) !== undefined);
    expect(metric(`${label}.disconnect_playout_cleared_ms`)).toMatch(/^[1-9]\d*$/);
    expect(recording).toContainEqual(expect.objectContaining({ truncate: true }));
  });

  it("paces 20 ms carrier frames and drops late audio after an interruption", async () => {
    const { socket, session, metric } = await openCall(carrier);
    speak(session, contextId, 16000);
    await waitForCondition(() => socket.json("media").length > 0);
    const [first] = socket.json("media");
    expect(first).toMatchObject({ event: "media", ...carrier.identity });
    expect(payloads(socket)[0]).toHaveLength(160);
    expect(socket.json("media").length).toBeLessThan(5);
    expect(socket.json("mark")).toEqual([]);

    interrupt(session, contextId);
    await waitForCondition(() => metric(`${label}.interrupt_onset_to_media_silent_ms`) !== undefined);
    const sent = socket.json("media").length;
    speak(session, contextId, 320);
    endSpeech(session, contextId);
    await sleep(50);
    expect(socket.json("media")).toHaveLength(sent);
    expect(socket.json("mark")).toEqual([]);
    expect(socket.json("clear")).toEqual(label === "smartpbx" ? [] : [{ event: "clear", ...carrier.identity }]);
    expect(metric("smartpbx.interrupt_no_playback_clear")).toBe(label === "smartpbx" ? "1" : undefined);
    expect(metric(`${label}.playout_drained`)).toBeUndefined();
  });

  it("drops the overflow tail without closing the call", async () => {
    const { socket, session, metric, recording } = await openCall(carrier, { maxQueuedOutputAudioMs: 100 });
    speak(session, contextId, 2560);
    await waitForCondition(() => metric(`${label}.overflow_playout_cleared_ms`) !== undefined);
    expect(Number(metric(`${label}.overflow_playout_cleared_ms`))).toBeGreaterThan(0);
    expect(recording).toContainEqual(expect.objectContaining({ truncate: true }));
    expect(socket.isOpen).toBe(true);
  });

  it("closes a slow consumer with 1013 before buffers grow", async () => {
    const { socket, session, metric } = await openCall(carrier, { limits: { maxBufferedAmountBytes: 1 } });
    speak(session, contextId, 320);
    await waitForCondition(() => metric(`${label}.send_buffer_playout_cleared_ms`) !== undefined);
    expect(socket.closed).toEqual({ code: 1013, reason: "websocket send buffer exceeded" });
    expect(metric(`${label}.send_buffer_playout_cleared_ms`)).toBe("20");
    expect(metric(`${label}.mark_sent`)).toBeUndefined();
  });

  it("closes an oversized message with 1009 before parsing", async () => {
    const { socket, received } = await openCall(carrier, { limits: { maxInboundMessageBytes: 8 } });
    expect(socket.closed).toEqual({ code: 1009, reason: "websocket message too large" });
    expect(received).toEqual([]);
  });

  it("closes with 1000 once the maximum duration passes", async () => {
    const { socket } = await openCall(carrier, { limits: { maxSessionDurationMs: 10 } });
    await waitForCondition(() => socket.closed !== null);
    expect(socket.closed).toEqual({ code: 1000, reason: "websocket max session duration exceeded" });
  });

  it("reports playout completion for exactly the audio that was sent", async () => {
    const { session } = await openCall(carrier);
    const progress = collectPackets(session.bus, "tts.playout_progress");
    speak(session, contextId, 3200);
    endSpeech(session, contextId);
    await waitForCondition(() => progress.at(-1)?.complete === true);
    expect(progress.at(-1)).toMatchObject({ contextId, playedOutMs: 200 });
  });

  it("types DTMF digits without touching the speech path, even during playout", async () => {
    const { socket, session } = await openCall(carrier);
    const speechPath: unknown[] = [];
    const digits = collectPackets(session.bus, "dtmf.received");
    for (const kind of [
      "user.audio_received", "stt.audio", "vad.audio", "vad.speech_started", "vad.speech_ended",
      "vad.speech_activity", "interrupt.detected", "interrupt.tts", "interrupt.llm", "interrupt.stt",
    ] as const) session.bus.on(kind, (pkt) => void speechPath.push(pkt));
    speak(session, contextId, 320);
    socket.emit({ event: "dtmf", dtmf: { digit: "#" } });
    await waitForCondition(() => digits.length === 1);
    expect(digits[0]).toMatchObject({ kind: "dtmf.received", digit: "#", rawDigit: "#", provider: label, contextId });
    expect(speechPath).toEqual([]);
  });

  it.each([
    ["before start", null, "5", `${label}.dtmf.before_start`],
    ["that is not a digit", carrier.start(), "??", "dtmf.unparsed"],
  ])("records DTMF %s as a metric only", async (_case, start, digit, name) => {
    const { socket, session, metric } = await openCall(carrier, { start });
    const digits = collectPackets(session.bus, "dtmf.received");
    socket.emit({ event: "dtmf", dtmf: { digit } });
    await waitForCondition(() => metric(name) !== undefined);
    expect(metric(name)).toBe("1");
    expect(digits).toEqual([]);
  });

  it("ducks the background bed under speech and fills silence between turns", async () => {
    const { socket, session } = await openCall(carrier, {
      backgroundAudio: {
        ambient: { pcm: new Int16Array(320).fill(4000), sampleRateHz: 16000, gain: 0.5 },
        duckWhileSpeaking: 0.5,
        fadeMs: 0,
      },
    });
    const level = (frame: Buffer): number => decodeMuLawToPcm16(frame)[80]!;
    await waitForCondition(() => payloads(socket).length > 0);
    expect(Math.abs(level(payloads(socket)[0]!) - 2000)).toBeLessThan(220);
    speak(session, contextId, 640);
    await waitForCondition(() => payloads(socket).some((frame) => Math.abs(level(frame) - 1000) < 120));
  });

  it("keeps the room going without gaps, also right after the caller interrupts", async () => {
    const { socket, session } = await openCall(carrier, {
      backgroundAudio: { ambient: { pcm: new Int16Array(320).fill(4000), sampleRateHz: 16000 } },
    });
    const sentMs = (): number => payloads(socket).reduce((sum, frame) => sum + frame.length / 8, 0);
    const startedAt = Date.now();
    await sleep(200);
    expect(sentMs()).toBeGreaterThanOrEqual(Date.now() - startedAt - 25);

    speak(session, contextId, 48_000);
    await sleep(60);
    session.bus.push(Route.Critical, { kind: "interrupt.tts", contextId, timestampMs: Date.now() });
    await sleep(20);
    const interruptedAt = Date.now();
    const before = sentMs();
    await sleep(200);
    expect(sentMs() - before).toBeGreaterThanOrEqual(Date.now() - interruptedAt - 45);
  });

  it("plays the thinking sound from the end of the caller's turn until the reply", async () => {
    const { socket, session } = await openCall(carrier, {
      backgroundAudio: { thinking: { pcm: new Int16Array(320).fill(4000), sampleRateHz: 16000, gain: 1 }, fadeMs: 0 },
    });
    await sleep(60);
    expect(payloads(socket)).toEqual([]);
    session.bus.push(Route.Main, { kind: "eos.turn_complete", contextId, timestampMs: Date.now(), text: "hi", transcripts: [] });
    const heard = (): boolean => payloads(socket).some((frame) => decodeMuLawToPcm16(frame)[80]! > 3500);
    await sleep(120);
    expect(heard()).toBe(false);
    await waitForCondition(heard);
    speak(session, contextId, 320);
    await sleep(80);
    const settled = payloads(socket).length;
    await sleep(80);
    expect(payloads(socket)).toHaveLength(settled);
  });
});

describe.each(MARKING_CARRIERS)("$name playback marks", (carrier) => {
  const { label, contextId } = carrier;

  it("marks playback and holds the end mark until earlier marks are acknowledged", async () => {
    const { socket, session, metrics } = await openCall(carrier);
    speak(session, contextId, 320);
    endSpeech(session, contextId);
    const mark = { event: "mark", ...carrier.identity, mark: { name: `${contextId}:1` } };
    await waitForCondition(() => socket.json("mark").length === 1);
    await sleep(30);
    expect(socket.json("mark")).toEqual([mark]);

    socket.emit(mark);
    await waitForCondition(() => socket.json("mark").length === 2);
    expect(socket.json("mark")[1]).toEqual({ ...mark, mark: { name: `${contextId}:end` } });
    await waitForCondition(() => metrics.some((metric) => metric.name === `${label}.mark_received`));
    expect(metrics).toContainEqual(
      expect.objectContaining({ contextId, name: `${label}.mark_received`, value: `${contextId}:1` }),
    );
  });

  it("hangs up on a goodbye only when the carrier has played all of it", async () => {
    const { socket, session } = await openCall(carrier);
    speak(session, "goodbye", 1600);
    endSpeech(session, "goodbye");
    session.bus.push(Route.Critical, sessionDisconnect("goodbye", Date.now(), "done"));
    await waitForCondition(() => socket.json("mark").length > 0);
    await sleep(300);
    expect(socket.closed).toBeNull();

    for (const mark of socket.json("mark")) socket.emit(mark);
    await waitForCondition(() => socket.closed !== null);
  });

  it("records timestamp gaps and regressions but keeps the media", async () => {
    const { received, media, metric } = await openCall(carrier);
    const frame = encodePcm16ToMuLaw(new Int16Array(160));
    media(frame, { chunk: 1, timestamp: 0 });
    media(frame, { chunk: 2, timestamp: 60 });
    media(frame, { chunk: 3, timestamp: 40 });
    await waitForCondition(() => metric(`${label}.media_timestamp_regression`) !== undefined);
    expect(received).toHaveLength(3);
    expect(metric(`${label}.media_timestamp_gap`)).toBe(JSON.stringify({ expected: 20, actual: 60, missedMs: 40 }));
    expect(metric(`${label}.media_timestamp_regression`)).toBe(JSON.stringify({ previous: 60, actual: 40 }));
  });

  it("records envelope sequence gaps", async () => {
    const { media, metric } = await openCall(carrier, { start: { ...carrier.start(), [carrier.sequenceField]: "1" } });
    media(ULAW, { sequence: 4 });
    await waitForCondition(() => metric(`${label}.sequence_gap`) !== undefined);
    expect(metric(`${label}.sequence_gap`)).toBe(gap(2, 4));
  });
});

describe("SmartPBX playout", () => {
  it("reports a local drain because the provider has no playback marks", async () => {
    const { socket, session, metric } = await openCall(SMARTPBX);
    speak(session, SMARTPBX.contextId, 640);
    endSpeech(session, SMARTPBX.contextId);
    await waitForCondition(() => metric("smartpbx.playout_drained") === "1");
    expect(socket.json("media")).toHaveLength(2);
    expect(metric("smartpbx.stop_playout_cleared_ms")).toBeUndefined();
  });
});

describe("Twilio media ordering", () => {
  it("records chunk gaps but keeps monotonic media", async () => {
    const { received, media, metric } = await openCall(TWILIO);
    media(ULAW, { chunk: 1 });
    media(ULAW, { chunk: 4 });
    await waitForCondition(() => metric("twilio.media_chunk_gap") !== undefined);
    expect(received).toHaveLength(2);
    expect(metric("twilio.media_chunk_gap")).toBe(gap(2, 4));
  });

  it.each([
    ["media.chunk", { chunk: 2 }],
    ["sequenceNumber", { sequence: 2 }],
  ])("rejects a duplicate %s before forwarding it", async (field, options) => {
    const { socket, received, media } = await openCall(TWILIO);
    media(ULAW, options);
    media(ULAW, options);
    await sleep(10);
    expect(received).toHaveLength(1);
    expect(socket.json("syrinx_error")).toMatchObject([
      { error: { category: "invalid_input", message: `Twilio ${field} must increase monotonically: 2 -> 2` } },
    ]);
  });
});

describe("Telnyx media ordering", () => {
  const frame = (first: number): Int16Array => new Int16Array([first, first + 1, first + 2, first + 3]);
  const openL16 = (options: CallOptions = {}) => openCall(TELNYX, { start: telnyxStart("L16", 16000), ...options });

  it("reorders chunks before forwarding audio", async () => {
    const { received, media } = await openL16();
    for (const chunk of [1, 3, 2]) media(bigEndian(frame(chunk * 100)), { chunk });
    await waitForCondition(() => received.length === 3);
    expect(received.map((packet) => pcm16BytesToSamples(packet.audio))).toEqual([frame(100), frame(200), frame(300)]);
  });

  it("gives up on a missing chunk once the reorder window is full", async () => {
    const { received, media, metric } = await openL16({ maxInboundReorderFrames: 1 });
    for (const chunk of [1, 4, 5]) media(bigEndian(frame(chunk)), { chunk });
    await waitForCondition(() => received.length === 3 && metric("telnyx.media_chunk_gap") !== undefined);
    expect(metric("telnyx.media_chunk_gap")).toBe(gap(2, 4));
  });

  it("flushes held chunks when the socket drops, then closes the session", async () => {
    const { socket, session, received, media, metric } = await openL16();
    media(bigEndian(frame(1)), { chunk: 1 });
    media(bigEndian(frame(300)), { chunk: 3 });
    await waitForCondition(() => received.length === 1);
    socket.close(1006, "");
    await waitForCondition(() => received.length === 2 && session.state === SessionState.Closed);
    expect(pcm16BytesToSamples(received[1]!.audio)).toEqual(frame(300));
    expect(metric("telnyx.media_chunk_gap")).toBe(gap(2, 3));
  });

  it("drops duplicate chunks and keeps regressing sequence numbers, with metrics for both", async () => {
    const { socket, received, media, metric } = await openCall(TELNYX);
    media(ULAW, { chunk: 1, sequence: 3 });
    media(ULAW, { chunk: 2, sequence: 2 });
    media(ULAW, { chunk: 2, sequence: 4 });
    await waitForCondition(() => metric("telnyx.media_chunk_duplicate") !== undefined);
    expect(received).toHaveLength(2);
    expect(metric("telnyx.media_chunk_duplicate")).toBe(JSON.stringify({ expected: 3, received: 2 }));
    expect(metric("telnyx.sequence_regression")).toBe(JSON.stringify({ previous: 3, actual: 2 }));
    expect(socket.json("error")).toEqual([]);
  });

  it("drops a duplicate of a chunk still held for reordering", async () => {
    const { received, media, metrics } = await openL16();
    for (const chunk of [1, 3, 3, 2]) media(bigEndian(frame(chunk * 100)), { chunk });
    await waitForCondition(() => received.length >= 3 && metrics.length > 0);
    await sleep(10);
    expect(received.map((packet) => pcm16BytesToSamples(packet.audio))).toEqual([frame(100), frame(200), frame(300)]);
    expect(metrics.filter((entry) => entry.name === "telnyx.media_chunk_duplicate").map((entry) => entry.value)).toEqual([
      JSON.stringify({ expected: 2, received: 3 }),
    ]);
  });
});

describe("carrier codecs", () => {
  const tone = (length: number, rate: number): Int16Array =>
    Int16Array.from({ length }, (_, i) => Math.round(5000 * Math.sin((2 * Math.PI * 400 * i) / rate)));
  const levels = new Int16Array([0, 1000, -1000, 3000]);

  it.each<[string, Carrier, Message, Uint8Array, Uint8Array | number]>([
    ["Telnyx L16", TELNYX, telnyxStart("L16", 16000), bigEndian(levels), pcm16SamplesToBytes(levels)],
    ["Telnyx PCMA", TELNYX, telnyxStart("PCMA", 8000), encodePcm16ToALaw(tone(160, 8000)), 640],
    ["Telnyx G722", TELNYX, telnyxStart("G722", 16000), encodeG722(createG722EncoderState(), tone(320, 16000)), 640],
    [
      "SmartPBX pcm16", SMARTPBX, smartPbxStart("pcm16", 24000), pcm16SamplesToBytes(new Int16Array([100, 200, 300])),
      pcm16SamplesToBytes(new StreamingPcm16Resampler(24000, 16000).process(new Int16Array([100, 200, 300]))),
    ],
    [
      "SmartPBX opus", SMARTPBX, smartPbxStart("opus", 48000),
      createBrowserOpusCodec({ frameDurationMs: 20 }).encodePcm16Frame(tone(960, 48000))[0]!, 640,
    ],
  ])("decodes %s into 16 kHz engine PCM16", async (_name, carrier, start, wire, expected) => {
    const { received, media } = await openCall(carrier, { start });
    media(wire);
    await waitForCondition(() => received.length === 1);
    expect(received[0]!.sampleRateHz).toBe(16000);
    if (typeof expected === "number") expect(received[0]!.audio).toHaveLength(expected);
    else expect(Buffer.from(received[0]!.audio)).toEqual(Buffer.from(expected));
  });

  it("answers in the codec the Telnyx stream negotiated", async () => {
    const { socket, session } = await openCall(TELNYX, { start: telnyxStart("PCMA", 8000) });
    speak(session, TELNYX.contextId, new Int16Array(320).fill(5500));
    await waitForCondition(() => payloads(socket).length === 1);
    expect(payloads(socket)[0]).toHaveLength(160);
    expect(Math.abs(decodeALawToPcm16(payloads(socket)[0]!)[80]! - 5500)).toBeLessThan(600);
  });

  it("sends configured big-endian L16 even when the caller sends PCMU", async () => {
    const { socket, session } = await openCall(TELNYX, { bidirectionalCodec: "L16" });
    speak(session, TELNYX.contextId, new Int16Array(320).fill(0x1234));
    await waitForCondition(() => payloads(socket).length === 1);
    expect(payloads(socket)[0]).toHaveLength(640);
    expect([...payloads(socket)[0]!.subarray(0, 2)]).toEqual([0x12, 0x34]);
  });

  it("sends SmartPBX pcm16 at 24 kHz", async () => {
    const { socket, session } = await openCall(SMARTPBX, { start: smartPbxStart("pcm16", 24000) });
    speak(session, SMARTPBX.contextId, levels);
    await waitForCondition(() => payloads(socket).length === 1);
    expect(Uint8Array.from(payloads(socket)[0]!)).toEqual(
      pcm16SamplesToBytes(new StreamingPcm16Resampler(16000, 24000).process(levels)),
    );
  });

  it("sends full SmartPBX opus frames, padding a partial frame only at the end of speech", async () => {
    const { socket, session } = await openCall(SMARTPBX, { start: smartPbxStart("opus", 48000) });
    speak(session, SMARTPBX.contextId, 80);
    await sleep(30);
    expect(payloads(socket)).toEqual([]);
    endSpeech(session, SMARTPBX.contextId);
    await waitForCondition(() => payloads(socket).length === 1);
    expect(createBrowserOpusCodec().decodeOpusFrame(payloads(socket)[0]!)).toHaveLength(960);
  });

  it.each([
    ["PCMU", 8000, 16000],
    ["PCMA", 8000, 16000],
    ["G722", 16000, 8000],
    ["L16", 16000, 8000],
  ])("validates the Telnyx %s sample rate", (encoding, accepted, rejected) => {
    const start = (sample_rate: number) => ({ media_format: { encoding, sample_rate, channels: 1 } });
    expect(validateTelnyxStart(start(accepted))).toEqual({ codec: encoding, sampleRateHz: accepted });
    expect(() => validateTelnyxStart(start(rejected))).toThrow(`${encoding} sample rate`);
  });
});

describe("Telnyx call control", () => {
  it("builds dtmf.send without credentials instead of calling out", async () => {
    const { session, metric } = await openCall(TELNYX);
    session.bus.push(Route.Critical, dtmfSend(TELNYX.contextId, Date.now(), "1w2"));
    await waitForCondition(() => metric("carrier.dtmf_send.no_credentials") !== undefined);
    expect(metric("carrier.dtmf_send.built")).toContain("telnyx");
    expect(metric("carrier.dtmf_send.built")).not.toContain("1w2");
  });

  it("carries the summarizer's handoff note into a warm transfer", async () => {
    const { session, metric } = await openCall(TELNYX, { warmTransferSummarizer: async () => "from summarizer seam" });
    session.bus.push(Route.Critical, callTransfer(TELNYX.contextId, Date.now(), "warm", "+15551234567"));
    await waitForCondition(() => metric("carrier.transfer.built") !== undefined);
    expect(metric("carrier.transfer.built")).toContain("from summarizer seam");
    expect(metric("carrier.transfer.built")).toContain("+15551234567");
  });
});
