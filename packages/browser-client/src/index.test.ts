import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeSyrinxAudioEnvelope, encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { SyrinxBrowserClient, type SyrinxBrowserClientEvent, type SyrinxBrowserClientOptions } from "./index.js";
import { FakeParam } from "./test-helpers.js";

let sockets: FakeWebSocket[] = [];

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  binaryType: BinaryType = "blob";
  readyState = FakeWebSocket.OPEN;
  readonly sent: unknown[] = [];

  constructor(readonly url: string | URL) {
    super();
    sockets.push(this);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  dispatch(type: string, fields: Record<string, unknown> = {}): void {
    this.dispatchEvent(Object.assign(new Event(type), fields));
  }

  receive(message: Record<string, unknown>): void {
    this.dispatch("message", { data: JSON.stringify(message) });
  }

  receiveAudio(turnEpoch: number, pcm = new Uint8Array([1, 0])): void {
    this.dispatch("message", { data: encodeSyrinxAudioEnvelope({ sampleRateHz: 16000, turnEpoch }, pcm).slice().buffer });
  }

  drop(code = 1006): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch("close", { code, reason: "" });
  }

  json(type: string): Array<Record<string, unknown>> {
    return this.sent
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .filter((message) => message.type === type);
  }

  envelopes() {
    return this.sent
      .filter((entry): entry is Uint8Array => entry instanceof Uint8Array)
      .map((entry) => decodeSyrinxAudioEnvelope(entry).header);
  }
}

beforeEach(() => {
  sockets = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function connectClient(options: Partial<SyrinxBrowserClientOptions> = {}) {
  const client = new SyrinxBrowserClient({ url: "ws://localhost/ws", ...options });
  const events: SyrinxBrowserClientEvent[] = [];
  client.on((event) => events.push(event));
  client.connect();
  return {
    client,
    events,
    socket: sockets[0]!,
    types: () => events.map((event) => event.type).filter((type) => type !== "message"),
    messages: () => events.flatMap((event) => (event.type === "message" ? [event.message] : [])),
    errors: () => events.flatMap((event) => (event.type === "error" ? [(event.error as Error).message] : [])),
    attempts: () => events.flatMap((event) => (event.type === "reconnecting" ? [event.attempt] : [])),
  };
}

async function receivePcmReady(socket: FakeWebSocket, fields: Record<string, unknown> = {}): Promise<void> {
  socket.receive({
    type: "ready",
    audio: { inputSampleRateHz: 16000, outputSampleRateHz: 16000, encoding: "pcm_s16le", channels: 1 },
    ...fields,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function connectReady(options: Partial<SyrinxBrowserClientOptions> = {}, ready: Record<string, unknown> = {}) {
  const connection = connectClient(options);
  connection.socket.dispatch("open");
  await receivePcmReady(connection.socket, ready);
  return connection;
}

function announcedEpoch(socket: FakeWebSocket, turnId: string): number {
  const epochs = socket.json("turn_change").filter((message) => message.turnId === turnId).map((message) => message.turnEpoch);
  expect(epochs).toHaveLength(1);
  return epochs[0] as number;
}

const FLOAT_AUDIO = new Float32Array([0, 0.5, 1]);
const FLOAT_OPTIONS = { fromSampleRateHz: 48000, toSampleRateHz: 16000, contextId: "turn-float" };
const PCM = new Uint8Array([1, 0, 2, 0]);
const PCM_BASE64 = Buffer.from(PCM).toString("base64");

describe("SyrinxBrowserClient — audio sequence", () => {
  it("adds monotonic sequence metadata to every audio send path by default", async () => {
    const { client, socket } = await connectReady();
    client.sendAudioBase64(PCM_BASE64, 16000, { contextId: "turn-json" });
    client.sendAudioPcm(PCM, 16000, { contextId: "turn-pcm" });
    client.sendFloat32Audio(FLOAT_AUDIO, FLOAT_OPTIONS);

    expect(socket.json("audio")[0]!.sequence).toBe(1);
    expect(socket.envelopes()).toMatchObject([
      { turnEpoch: announcedEpoch(socket, "turn-pcm"), sequence: 2 },
      { turnEpoch: announcedEpoch(socket, "turn-float"), sequence: 3 },
    ]);
  });

  it("honors explicit audio sequence overrides and advances later automatic sequences past them", async () => {
    const { client, socket } = await connectReady();
    client.sendAudioPcm(PCM, 16000, { contextId: "turn-pcm", sequence: 10 });
    client.sendFloat32Audio(FLOAT_AUDIO, FLOAT_OPTIONS);
    expect(socket.envelopes()).toMatchObject([
      { turnEpoch: announcedEpoch(socket, "turn-pcm"), sequence: 10 },
      { turnEpoch: announcedEpoch(socket, "turn-float"), sequence: 11 },
    ]);
  });

  it("announces a turn once, before its first binary frame, and again after a reconnect", async () => {
    const { client, socket } = await connectReady();
    socket.sent.length = 0;
    client.sendAudioPcm(PCM, 16000, { contextId: "turn-a" });
    client.sendAudioPcm(PCM, 16000, { contextId: "turn-a" });
    client.sendAudioPcm(PCM, 16000);
    expect(typeof socket.sent[0]).toBe("string");
    const epoch = announcedEpoch(socket, "turn-a");
    expect(socket.envelopes().map((header) => header.turnEpoch)).toEqual([epoch, epoch, 0]);

    await receivePcmReady(socket);
    socket.sent.length = 0;
    client.sendAudioPcm(PCM, 16000, { contextId: "turn-a" });
    expect(announcedEpoch(socket, "turn-a")).toBeGreaterThan(0);
  });

  it("names the turn of assistant audio from ready and turn_change, and rejects an unknown epoch", () => {
    const { socket, events } = connectClient();
    socket.receive({ type: "ready", turnId: "turn-first", turnEpoch: 1 });
    for (const epoch of [1, 0]) socket.receiveAudio(epoch);
    socket.receive({ type: "turn_change", turnId: "turn-next", turnEpoch: 3 });
    for (const epoch of [3, 0, 1, 99]) socket.receiveAudio(epoch);

    expect(events.flatMap((event) => (event.type === "audio" ? [event.metadata?.contextId] : []))).toEqual([
      "turn-first",
      "turn-first",
      "turn-next",
      "turn-next",
      "turn-first",
    ]);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { message: expect.stringContaining("turnEpoch 99 was never announced") },
    });
  });

  it("rejects duplicate or regressing explicit audio sequence overrides before sending", async () => {
    const { client, socket } = connectClient();
    client.sendAudioBase64(PCM_BASE64, 16000, { contextId: "turn-json", sequence: 3 });
    await receivePcmReady(socket);
    expect(() => client.sendAudioPcm(PCM, 16000, { contextId: "turn-pcm", sequence: 3 })).toThrow(
      "audio sequence must increase monotonically: 3 -> 3",
    );
    expect(() => client.sendFloat32Audio(FLOAT_AUDIO, { ...FLOAT_OPTIONS, sequence: 2 })).toThrow(
      "audio sequence must increase monotonically: 3 -> 2",
    );
    expect(socket.json("audio")).toHaveLength(1);
    expect(socket.envelopes()).toEqual([]);
  });
});

describe("SyrinxBrowserClient — server messages", () => {
  const tool = { turnId: "turn-1", toolId: "t1", toolName: "consult_knowledge" };

  it.each<[string, Record<string, unknown>]>([
    ["ready with resume details", { type: "ready", sessionId: "sess-abc", resumed: true, resumeWindowMs: 15000 }],
    ["tts_chunk", {
      type: "tts_chunk",
      turnId: "turn-1",
      sequence: 1,
      sampleRateHz: 16000,
      encoding: "pcm_s16le",
      channels: 1,
      byteLength: 320,
      durationMs: 10,
    }],
    ["client_message", { type: "client_message", turnId: "turn-1", payload: { card: "invoice", amount: 42 } }],
    ["metrics", {
      type: "metrics",
      turnId: "turn-1",
      correlationId: "turn-1",
      ttfaMs: 900,
      anchor: "speech_end",
      unattributedMs: 0,
      parts: [{ name: "tools", ms: 420, owner: "find_order" }],
      retrievalMs: 120,
      llmTtftMs: 300,
      ttsTtfbMs: 200,
      speechEndMs: 1000,
      textReadyMs: 1500,
      firstAudioByteMs: 1700,
      firstAudioPlayedMs: 1900,
      lastAudioPlayedMs: 2500,
      ttfaPlayedMs: 900,
    }],
    ["tool_call_started", { type: "tool_call_started", ...tool }],
    ["tool_call_delayed", { type: "tool_call_delayed", ...tool, afterMs: 2000 }],
    ["tool_call_complete", { type: "tool_call_complete", ...tool }],
    ["tool_call_failed", { type: "tool_call_failed", ...tool }],
  ])("surfaces a %s message intact", (_type, message) => {
    const { socket, messages, errors } = connectClient();
    socket.receive(message);
    expect(messages()).toEqual([message]);
    expect(errors()).toEqual([]);
  });

  it("ignores Cloudflare Agents SDK control frames (cf_agent_*) without a spurious error", () => {
    const { socket, messages, errors } = connectClient();
    const turn = { type: "turn_complete", turnId: "t1", transcript: "hi" };
    socket.receive({ type: "cf_agent_mcp_servers", mcp: {} });
    socket.receive({ type: "cf_agent_state", state: {} });
    socket.receive(turn);
    expect(errors()).toEqual([]);
    expect(messages()).toEqual([turn]);
  });

  it("surfaces malformed server JSON messages as client errors", () => {
    const { socket, messages, errors } = connectClient();
    socket.receive({ type: "agent_chunk", turnId: "turn-1", text: 42 });
    expect(messages()).toEqual([]);
    expect(errors()).toEqual(["agent_chunk.text must be a non-empty string"]);
  });

  it("has no sessionId until the ready message names one", () => {
    const { client, socket } = connectClient();
    expect(client.sessionId).toBeNull();
    socket.receive({ type: "ready", sessionId: "sess-abc" });
    expect(client.sessionId).toBe("sess-abc");
  });
});

describe("SyrinxBrowserClient — reconnect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  function connectOpen(reconnect?: SyrinxBrowserClientOptions["reconnect"]) {
    const connection = connectClient({ reconnect, keepaliveIntervalMs: false });
    connection.socket.dispatch("open");
    return connection;
  }

  it.each([
    ["resumes the session", { sessionId: "sess-xyz", resumed: true, resumeWindowMs: 15000 }, ["resumed"]],
    ["does not claim to resume a new session", { sessionId: "sess-new", resumed: false }, []],
  ])("re-dials with the sessionId after an unexpected close and %s", async (_case, ready, outcome) => {
    const { socket, types } = connectOpen({ baseDelayMs: 100, maxAttempts: 3 });
    socket.receive({ type: "ready", sessionId: "sess-xyz" });
    socket.drop();
    expect(types()).toEqual(["open", "reconnecting"]);
    expect(sockets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
    expect(String(sockets[1]!.url)).toContain("sessionId=sess-xyz");
    sockets[1]!.dispatch("open");
    sockets[1]!.receive({ type: "ready", ...ready });
    expect(types()).toEqual(["open", "reconnecting", "reconnected", ...outcome]);
  });

  it("delays grow exponentially between attempts", async () => {
    const { events } = connectOpen({ baseDelayMs: 1000, maxDelayMs: 30_000, maxAttempts: 5 });
    sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(1200);
    sockets[1]!.drop();
    const delays = events.flatMap((event) => (event.type === "reconnecting" ? [event.delayMs] : []));
    expect(delays[0]).toBeGreaterThanOrEqual(1000);
    expect(delays[0]).toBeLessThanOrEqual(1200);
    expect(delays[1]).toBeGreaterThanOrEqual(2000);
    expect(delays[1]).toBeLessThanOrEqual(2400);
  });

  it("connect() during CLOSING opens a new socket after the closing socket finishes", () => {
    const { client, socket } = connectClient({ reconnect: false, keepaliveIntervalMs: false });
    socket.readyState = FakeWebSocket.CLOSING;
    client.connect();
    expect(sockets).toHaveLength(1);
    socket.drop(1000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.readyState).toBe(FakeWebSocket.OPEN);
  });

  it("does not call back when the agent ends the call", () => {
    const { events, socket } = connectOpen();
    socket.drop(1000);
    expect(events.map((event) => event.type)).toEqual(["open", "close"]);
  });

  it("clean app-initiated close does not reconnect and emits close", () => {
    const { client, socket, events, types } = connectOpen();
    client.close(1000, "done");
    socket.dispatch("close", { code: 1000, reason: "done" });
    expect(types()).toEqual(["open", "close"]);
    expect(events.at(-1)).toEqual({ type: "close", code: 1000, reason: "done" });
    expect(sockets).toHaveLength(1);
  });

  it("storm cap stops reconnecting after maxAttempts and emits close", async () => {
    const { types, attempts } = connectOpen({ maxAttempts: 2, baseDelayMs: 10 });
    sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(30);
    sockets[1]!.drop();
    await vi.advanceTimersByTimeAsync(60);
    sockets[2]!.drop();
    expect(attempts()).toEqual([1, 2]);
    expect(types().filter((type) => type === "close")).toHaveLength(1);
    expect(sockets).toHaveLength(3);
  });

  it("reconnect disabled entirely with reconnect:false emits close on unexpected disconnect", () => {
    const { socket, types } = connectOpen(false);
    socket.drop();
    expect(types()).toEqual(["open", "close"]);
    expect(sockets).toHaveLength(1);
  });

  it("resets reconnect counter after a successful reconnect", async () => {
    const { attempts } = connectOpen({ maxAttempts: 2, baseDelayMs: 10 });
    sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(30);
    sockets[1]!.dispatch("open");
    sockets[1]!.drop();
    expect(attempts()).toEqual([1, 1]);
  });

  it("gives up after maxQuickFailures open-then-die flaps even when maxAttempts is high", async () => {
    const { types } = connectOpen({ maxAttempts: 100, baseDelayMs: 10, minStableMs: 5_000, maxQuickFailures: 3 });
    for (let i = 0; i < 3; i += 1) {
      if (i > 0) sockets[i]!.dispatch("open");
      sockets[i]!.drop();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(types().filter((type) => type === "close")).toHaveLength(1);
    expect(sockets).toHaveLength(3);
  });
});

describe("SyrinxBrowserClient — keepalive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  function connectOpen(keepaliveIntervalMs?: number | false) {
    const connection = connectClient({ keepaliveIntervalMs, reconnect: false });
    connection.socket.dispatch("open");
    return { ...connection, pings: () => connection.socket.json("ping") };
  }

  it.each<[string, number | false | undefined, number, number]>([
    ["no ping before the interval has elapsed", 5000, 4999, 0],
    ["a ping at the configured interval", 5000, 5000, 1],
    ["a ping at each interval", 5000, 15000, 3],
    ["no pings when keepalive is disabled", false, 60000, 0],
    ["a ping every 10 s by default", undefined, 10000, 1],
  ])("sends %s", async (_case, intervalMs, elapsedMs, count) => {
    const { pings } = connectOpen(intervalMs);
    await vi.advanceTimersByTimeAsync(elapsedMs);
    expect(pings()).toEqual(Array(count).fill({ type: "ping" }));
  });

  it("stops pings after clean close", async () => {
    const { client, socket, pings } = connectOpen(5000);
    client.close();
    socket.dispatch("close", { code: 1000, reason: "" });
    await vi.advanceTimersByTimeAsync(20000);
    expect(pings()).toEqual([]);
  });

  it("stops keepalive and emits error when ping send races a socket close", async () => {
    const { socket, errors } = connectOpen(5000);
    socket.send = () => {
      throw new Error("socket closed during ping");
    };
    await vi.advanceTimersByTimeAsync(10000);
    expect(errors()).toEqual(["socket closed during ping"]);
  });
});

describe("a loud sound at the microphone while the agent talks", () => {
  const SPEECH = 8000;
  const QUIET = 100;

  async function talk(options: Partial<SyrinxBrowserClientOptions> = {}) {
    const volume = new FakeParam();
    const context = {
      currentTime: 0,
      destination: {},
      createGain: () => ({ gain: volume, connect: () => undefined }),
      createBuffer: (_channels: number, length: number, sampleRate: number) => ({
        duration: length / sampleRate,
        copyToChannel: () => undefined,
      }),
      createBufferSource: () => ({ connect: () => undefined, start: () => undefined, stop: () => undefined }),
    };
    const { client, socket } = await connectReady(
      { ...options, audioContext: context as unknown as AudioContext },
      { turnId: "assistant-turn", turnEpoch: 1 },
    );
    const reply = (): void => socket.receiveAudio(1, new Uint8Array(new Int16Array(16_000 * 10).fill(1000).buffer));
    const hear = (amplitude: number, durationMs: number): void => {
      const frame = new Int16Array(320).fill(amplitude);
      for (let at = 0; at < durationMs; at += 20) {
        client.sendAudioPcm(frame, 16000);
        context.currentTime += 0.02;
      }
    };
    return { socket, context, reply, hear, volumeNow: () => volume.at(context.currentTime) };
  }

  it("turns the agent down at once, and up again when the server lets it go on", async () => {
    const { socket, context, reply, hear, volumeNow } = await talk();
    reply();
    hear(SPEECH, 220);
    expect(volumeNow()).toBeLessThan(0.2);
    hear(QUIET, 200);
    context.currentTime += 1.5;
    expect(volumeNow()).toBeGreaterThan(0.95);
    expect(socket.json("client_interrupt")).toEqual([]);
  });

  it("plays the next reply at full volume when the server stops this one", async () => {
    const { socket, reply, hear, volumeNow } = await talk();
    reply();
    hear(SPEECH, 220);
    socket.dispatch("message", { data: JSON.stringify({ type: "audio_clear", turnId: "assistant-turn" }) });
    hear(QUIET, 20);
    expect(volumeNow()).toBe(1);
  });

  it("gets used to a steady noise", async () => {
    const { context, reply, hear, volumeNow } = await talk();
    hear(2000, 3000);
    reply();
    hear(2000, 400);
    expect(volumeNow()).toBe(1);
    hear(QUIET, 40);
    hear(2000, 400);
    context.currentTime += 0.1;
    expect(volumeNow()).toBe(1);
  });

  it.each<[string, Partial<SyrinxBrowserClientOptions>, number, number]>([
    ["a quiet sound", {}, QUIET, 1000],
    ["a short knock", {}, SPEECH, 60],
    ["any sound when bargeIn is false", { bargeIn: false }, SPEECH, 400],
  ])("does not turn the agent down for %s", async (_case, options, amplitude, durationMs) => {
    const { reply, hear, volumeNow } = await talk(options);
    reply();
    hear(amplitude, durationMs);
    expect(volumeNow()).toBe(1);
  });
});
