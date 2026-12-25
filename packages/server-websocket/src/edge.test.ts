import { describe, expect, it } from "vitest";
import {
  MediaPlane,
  PipelineBusImpl,
  Route,
  VoiceAgentSession as VoiceAgentSessionImpl,
  decodeSyrinxAudioEnvelope,
  encodeSyrinxAudioEnvelope,
  type Scheduler,
  type ScheduledCallback,
  type ConversationMetricPacket,
  type UserAudioReceivedPacket,
  type VoiceAgentSession,
  type VoiceAgentSessionEvents,
} from "@kuralle-syrinx/core";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "@kuralle-syrinx/core/audio";
import { createBrowserOpusCodec } from "@kuralle-syrinx/media-wasm/opus";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";
import { InMemorySessionStore } from "./session-store.js";
import { runVoiceEdgeWebSocketConnection, type EdgeRecorder } from "./edge.js";
import { CORE_METRICS_FIELDS } from "./turn-metrics.js";

const KEEP_ALIVE_KEY = "voice.edge.keep_alive";

class ManualScheduler implements Scheduler {
  readonly tasks = new Map<string, ScheduledCallback>();
  schedule(key: string, _delayMs: number, cb: ScheduledCallback): void {
    this.tasks.set(key, cb);
  }
  cancel(key: string): void {
    this.tasks.delete(key);
  }
  async fire(key: string): Promise<void> {
    const cb = this.tasks.get(key);
    this.tasks.delete(key);
    if (cb) await cb();
  }
}

class FakeSocket implements ManagedSocket {
  isOpen = true;
  disposed = false;
  readonly sent: SocketData[] = [];
  #onMessage?: (data: SocketData, isBinary: boolean) => void;
  #onClose?: (code: number, reason: string) => void;
  #onError?: (err: Error) => void;
  get isOpenValue(): boolean {
    return this.isOpen;
  }
  send(data: SocketData): void {
    this.sent.push(data);
  }
  keepAlivePing(): void {}
  async verify(): Promise<boolean> {
    return this.isOpen;
  }
  dispose(): void {
    this.disposed = true;
    this.isOpen = false;
    this.#onClose?.(1000, "disposed");
  }
  onOpen(): void {}
  onMessage(handler: (data: SocketData, isBinary: boolean) => void): void {
    this.#onMessage = handler;
  }
  onClose(handler: (code: number, reason: string) => void): void {
    this.#onClose = handler;
  }
  onError(handler: (err: Error) => void): void {
    this.#onError = handler;
  }
  emit(data: SocketData, isBinary = false): void {
    this.#onMessage?.(data, isBinary);
  }
  emitError(err: Error = new Error("socket error")): void {
    this.#onError?.(err);
  }
  json(): Array<Record<string, unknown>> {
    return this.sent
      .filter((s): s is string => typeof s === "string")
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

interface FakeVoiceAgentSession extends VoiceAgentSession {
  readonly fireTurnLatency: (event: Parameters<VoiceAgentSessionEvents["turn_latency"]>[0]) => void;
}

function fakeSession(received: UserAudioReceivedPacket[] = []): FakeVoiceAgentSession {
  const bus = new PipelineBusImpl();
  bus.on("user.audio_received", (pkt) => {
    received.push(pkt as UserAudioReceivedPacket);
  });
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return withMediaPlane({
    bus,
    committedTranscript: () => [],
    async start() {
      void bus.start();
    },
    async close() {
      bus.stop();
    },
    on(event: string, handler: (event: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
    },
    off(event: string, handler: (event: unknown) => void) {
      listeners.get(event)?.delete(handler);
    },
    requestClientInterrupt() {},
    noteSessionStart() {},
    fireTurnLatency(event: unknown) {
      for (const handler of listeners.get("turn_latency") ?? []) handler(event);
    },
  }) as unknown as FakeVoiceAgentSession;
}

function runConnection(
  socket: FakeSocket,
  scheduler: ManualScheduler,
  opts: {
    idleTimeoutMs?: number;
    keepAliveIntervalMs?: number;
    rawBinaryInput?: boolean;
    received?: UserAudioReceivedPacket[];
  } = {},
) {
  const received = opts.received ?? [];
  return runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
    sessionStore: new InMemorySessionStore(),
    scheduler,
    createSession: () => fakeSession(received),
    idleTimeoutMs: opts.idleTimeoutMs,
    keepAliveIntervalMs: opts.keepAliveIntervalMs,
    rawBinaryInput: opts.rawBinaryInput,
  });
}

function waitForReady(socket: FakeSocket): void {
  expect(socket.json().some((m) => m.type === "ready")).toBe(true);
}

function withMediaPlane<T extends { readonly bus: PipelineBusImpl }>(session: T): T & { readonly media: MediaPlane } {
  const media = new MediaPlane();
  media.onInbound((frame) => {
    session.bus.push(Route.Media, {
      kind: "user.audio_received",
      contextId: frame.contextId,
      timestampMs: frame.timestampMs,
      audio: frame.bytes,
      sampleRateHz: frame.sampleRateHz,
    });
  });
  return { ...session, media };
}

describe("edge keep-alive / idle close", () => {
  it("arms a keep-alive heartbeat once the session is ready and re-arms while active", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runConnection(socket, scheduler, { idleTimeoutMs: 10_000, keepAliveIntervalMs: 1_000 });

    expect(socket.json().some((m) => m.type === "ready")).toBe(true);
    expect(scheduler.tasks.has(KEEP_ALIVE_KEY)).toBe(true);

    await scheduler.fire(KEEP_ALIVE_KEY);
    expect(socket.disposed).toBe(false);
    expect(scheduler.tasks.has(KEEP_ALIVE_KEY)).toBe(true);
  });

  it("closes a half-open client that has been idle past idleTimeoutMs", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runConnection(socket, scheduler, { idleTimeoutMs: 30, keepAliveIntervalMs: 1_000 });

    await new Promise((r) => setTimeout(r, 60));
    await scheduler.fire(KEEP_ALIVE_KEY);

    expect(socket.disposed).toBe(true);
    expect(socket.json().some((m) => m.type === "error" && m.category === "idle_timeout")).toBe(true);
  });

  it("a client message resets the idle window", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runConnection(socket, scheduler, { idleTimeoutMs: 30, keepAliveIntervalMs: 1_000 });

    await new Promise((r) => setTimeout(r, 60));
    socket.emit(JSON.stringify({ type: "ping" }));
    await scheduler.fire(KEEP_ALIVE_KEY);

    expect(socket.disposed).toBe(false);
    expect(scheduler.tasks.has(KEEP_ALIVE_KEY)).toBe(true);
  });

  it("keepAliveIntervalMs=0 disables the heartbeat entirely", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runConnection(socket, scheduler, { keepAliveIntervalMs: 0 });

    expect(socket.json().some((m) => m.type === "ready")).toBe(true);
    expect(scheduler.tasks.has(KEEP_ALIVE_KEY)).toBe(false);
  });
});

describe("edge inbound binary audio envelopes", () => {
  it("routes binary frames to the announced turn, and epoch 0 to the current turn", async () => {
    const received: UserAudioReceivedPacket[] = [];
    const socket = new FakeSocket();
    await runConnection(socket, new ManualScheduler(), { received });
    waitForReady(socket);
    const pcm = pcm16SamplesToBytes(new Int16Array([0, 32767, -32768, 16384]));

    socket.emit(JSON.stringify({ type: "turn_change", turnId: "turn-a", turnEpoch: 2 }));
    socket.emit(encodeSyrinxAudioEnvelope({ sampleRateHz: 16000, sequence: 1, turnEpoch: 2 }, pcm), true);
    socket.emit(encodeSyrinxAudioEnvelope({ sampleRateHz: 16000, sequence: 2 }, pcm), true);

    expect(received.map((pkt) => pkt.contextId)).toEqual(["turn-a", "turn-a"]);
    expect(received.map((pkt) => pkt.audio)).toEqual([pcm, pcm]);
    expect(socket.json().some((m) => m.type === "error")).toBe(false);
  });

  it("rejects a frame whose turn was never announced", async () => {
    const received: UserAudioReceivedPacket[] = [];
    const socket = new FakeSocket();
    await runConnection(socket, new ManualScheduler(), { received });
    waitForReady(socket);

    socket.emit(encodeSyrinxAudioEnvelope({ sampleRateHz: 16000, turnEpoch: 40 }, new Uint8Array(2)), true);

    expect(received).toEqual([]);
    expect(socket.json().at(-1)).toMatchObject({
      type: "error",
      category: "invalid_input",
      message: "Websocket audio turnEpoch 40 was never announced with turn_change",
    });
  });

  it("rejects raw binary audio unless rawBinaryInput is enabled", async () => {
    const received: UserAudioReceivedPacket[] = [];
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runConnection(socket, scheduler, { received });
    waitForReady(socket);

    socket.emit(new Uint8Array([1, 2, 3, 4]), true);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(received).toEqual([]);
    expect(socket.json()).toContainEqual({
      type: "error",
      component: "transport",
      category: "invalid_input",
      message: "Raw binary websocket audio is disabled; use syrinx.audio.v2 or JSON audio frames",
    });
  });
});

describe("edge browser opus", () => {
  type EdgeOptions = Pick<Parameters<typeof runVoiceEdgeWebSocketConnection>[2], "audioMode" | "browserOpusDownlink">;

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

  function join(chunks: readonly Int16Array[]): Int16Array {
    return Int16Array.from(chunks.flatMap((chunk) => Array.from(chunk)));
  }

  async function openEdge(options: EdgeOptions = {}) {
    const socket = new FakeSocket();
    const received: UserAudioReceivedPacket[] = [];
    const session = fakeSession(received);
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=opus"), {
      sessionStore: new InMemorySessionStore(),
      scheduler: new ManualScheduler(),
      createSession: () => session,
      ...options,
    });
    waitForReady(socket);
    return {
      socket,
      received,
      negotiate: (audioMode?: string) =>
        socket.emit(JSON.stringify({ type: "codec_capability", downlinkEncoding: "opus", audioMode })),
      speak: async (audio: Int16Array, end = true) => {
        session.bus.push(Route.Media, {
          kind: "tts.audio",
          contextId: "turn",
          timestampMs: Date.now(),
          audio: pcm16SamplesToBytes(audio),
          sampleRateHz: 24_000,
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (!end) return;
        session.bus.push(Route.Main, { kind: "tts.end", contextId: "turn", timestampMs: Date.now() });
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
      downlink: () =>
        socket.sent.filter((data): data is Uint8Array => data instanceof Uint8Array).map(decodeSyrinxAudioEnvelope),
      errors: () => socket.json().filter((message) => message["type"] === "error"),
    };
  }

  it.each(["speech", "music"] as const)("decodes a %s opus uplink into engine PCM16", async (mode) => {
    const edge = await openEdge();
    const client = createBrowserOpusCodec({ mode });
    client.encodePcm16Frame(tone(440, 48_000, 1)).forEach((packet, i) => {
      edge.socket.emit(
        encodeSyrinxAudioEnvelope(
          { sampleRateHz: 48_000, encoding: "opus", sequence: i + 1, durationMs: 20, audioMode: mode },
          packet,
        ),
        true,
      );
    });
    client.close();

    expect(edge.errors()).toEqual([]);
    expect(edge.received).toHaveLength(50);
    const heard = join(edge.received.map((pkt) => pcm16BytesToSamples(pkt.audio)));
    expect(amplitudeAt(heard.subarray(3_200, 12_800), 440, 16_000)).toBeGreaterThan(10_000);
    expect(amplitudeAt(heard.subarray(3_200, 12_800), 440, 16_000)).toBeLessThan(14_000);
  });

  it.each([
    ["speech", undefined, 440],
    ["music", "music", 9_000],
  ] as const)("sends agent speech as 48 kHz %s opus once the client asks for it", async (mode, requested, hz) => {
    const edge = await openEdge();
    edge.negotiate(requested);
    await edge.speak(tone(hz, 24_000, 1));

    const frames = edge.downlink();
    expect(edge.errors()).toEqual([]);
    expect(frames.length).toBeGreaterThanOrEqual(50);
    for (const { header } of frames) {
      expect(header).toMatchObject({ encoding: "opus", sampleRateHz: 48_000, durationMs: 20, audioMode: mode });
    }
    expect(edge.socket.json().filter((message) => message["type"] === "tts_chunk")).toHaveLength(frames.length);
    const client = createBrowserOpusCodec({ mode });
    const heard = join(frames.map(({ audio }) => client.decodeOpusFrame(audio)));
    client.close();
    expect(amplitudeAt(heard.subarray(9_600, 38_400), hz, 48_000)).toBeGreaterThan(8_000);
  });

  it("spends more bits on music than on speech", async () => {
    const bytes = async (audioMode: "speech" | "music"): Promise<number> => {
      const edge = await openEdge({ audioMode });
      edge.negotiate();
      await edge.speak(Int16Array.from({ length: 24_000 }, (_, i) => ((i * 7_919) % 8_191) - 4_095));
      return edge.downlink().reduce((sum, { audio }) => sum + audio.byteLength, 0);
    };
    expect(await bytes("music")).toBeGreaterThan(2 * (await bytes("speech")));
  });

  it("holds a partial frame until the utterance ends, then pads it out", async () => {
    const edge = await openEdge();
    edge.negotiate();
    await edge.speak(tone(440, 24_000, 0.01), false);
    expect(edge.downlink()).toHaveLength(0);
    await edge.speak(tone(440, 24_000, 0.005));
    expect(edge.downlink()).toHaveLength(1);
  });

  it.each([
    ["the client never asks for opus", {}, false],
    ["the host turns the opus downlink off", { browserOpusDownlink: false }, true],
  ])("keeps the downlink PCM16 when %s", async (_label, options, asks) => {
    const edge = await openEdge(options);
    if (asks) edge.negotiate();
    const audio = tone(440, 24_000, 0.02);
    await edge.speak(audio);
    expect(edge.downlink()).toMatchObject([{ header: { encoding: "pcm_s16le", sampleRateHz: 24_000 } }]);
    expect(edge.downlink()[0]!.audio).toEqual(pcm16SamplesToBytes(audio));
  });

  it("reports a corrupt opus packet and an unknown audio mode without dropping the session", async () => {
    const edge = await openEdge();
    edge.socket.emit(
      encodeSyrinxAudioEnvelope({ sampleRateHz: 48_000, encoding: "opus", durationMs: 20 }, new Uint8Array(3).fill(255)),
      true,
    );
    edge.negotiate("stadium");
    expect(edge.errors()).toHaveLength(2);
    expect(edge.socket.disposed).toBe(false);
  });
});

describe("edge inbound JSON audio (sample-rate handling)", () => {
  function sessionCapturing(
    audio: UserAudioReceivedPacket[],
    turns: Array<{ contextId: string; previousContextId?: string }>,
  ): VoiceAgentSession {
    const bus = new PipelineBusImpl();
    bus.on("user.audio_received", (p) => {
      audio.push(p as UserAudioReceivedPacket);
    });
    bus.on("turn.change", (p) => {
      turns.push(p as { contextId: string; previousContextId?: string });
    });
    return withMediaPlane({
      bus,
      async start() {
        void bus.start();
      },
      async close() {
        bus.stop();
      },
      on() {},
      off() {},
      requestClientInterrupt() {},
      noteSessionStart() {},
    }) as unknown as VoiceAgentSession;
  }

  it("resamples JSON audio from the client sampleRateHz to the engine input rate", async () => {
    const audio: UserAudioReceivedPacket[] = [];
    const turns: Array<{ contextId: string; previousContextId?: string }> = [];
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => sessionCapturing(audio, turns),
    });
    waitForReady(socket);

    const pcm8k = pcm16SamplesToBytes(new Int16Array(80).fill(1000));
    socket.emit(
      JSON.stringify({ type: "audio", audio: Buffer.from(pcm8k).toString("base64"), sampleRateHz: 8000, contextId: "json-turn" }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(audio).toHaveLength(1);
    expect(audio[0]!.audio.byteLength).toBeGreaterThan(pcm8k.byteLength * 1.5);
    expect(turns.some((t) => t.contextId === "json-turn")).toBe(true);
  });
});

describe("edge recorder finalize on disconnect", () => {
  function fakeRecorder() {
    const calls: Array<{ sessionId: string; closedAtMs: number }> = [];
    const rec: EdgeRecorder = {
      onUserAudio() {},
      onAssistantAudio() {},
      finalize(meta) {
        calls.push(meta);
      },
    };
    return { rec, calls };
  }

  it("finalizes the recording on an error-path disconnect, not just a clean close", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    const { rec, calls } = fakeRecorder();
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => fakeSession(),
      recorder: rec,
    });
    waitForReady(socket);

    socket.emitError(new Error("abnormal disconnect"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toHaveLength(1);
  });

  it("finalizes exactly once when both an error and a close fire", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    const { rec, calls } = fakeRecorder();
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => fakeSession(),
      recorder: rec,
    });
    waitForReady(socket);

    socket.emitError(new Error("drop"));
    socket.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toHaveLength(1);
  });
});

describe("edge barge-in downlink", () => {
  it("sends audio_clear and agent_interrupted when an interrupt is detected", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    const session = fakeSession();
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => session,
    });
    waitForReady(socket);

    session.bus.push(Route.Critical, {
      kind: "interrupt.detected",
      contextId: "assistant-turn",
      timestampMs: Date.now(),
      source: "vad",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(socket.json()).toContainEqual({ type: "audio_clear", turnId: "assistant-turn", reason: "barge_in" });
    expect(socket.json()).toContainEqual({ type: "agent_interrupted", turnId: "assistant-turn", reason: "barge_in" });
  });
});

describe("edge tool-call cues (G3/WBS-3)", () => {
  it("surfaces the typed lifecycle as tool_call_* wire messages: started → delayed → complete", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    const session = new VoiceAgentSessionImpl({ plugins: {}, delayCueAfterMs: 20 });
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => session,
    });
    waitForReady(socket);

    session.bus.push(Route.Main, {
      kind: "llm.tool_call",
      contextId: "turn-1",
      timestampMs: Date.now(),
      toolId: "t1",
      toolName: "consult_knowledge",
      toolArgs: { query: "fees" },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    session.bus.push(Route.Main, {
      kind: "llm.tool_result",
      contextId: "turn-1",
      timestampMs: Date.now(),
      toolId: "t1",
      toolName: "consult_knowledge",
      result: "answer",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(socket.json()).toContainEqual({
      type: "tool_call_started", turnId: "turn-1", toolId: "t1", toolName: "consult_knowledge",
    });
    expect(socket.json()).toContainEqual({
      type: "tool_call_delayed", turnId: "turn-1", toolId: "t1", toolName: "consult_knowledge", afterMs: 20,
    });
    expect(socket.json()).toContainEqual({
      type: "tool_call_complete", turnId: "turn-1", toolId: "t1", toolName: "consult_knowledge",
    });
  });

  it("surfaces tool_call_failed when a barge-in aborts the pending delegate (R5)", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    const session = new VoiceAgentSessionImpl({ plugins: {}, delayCueAfterMs: 0 });
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => session,
    });
    waitForReady(socket);

    session.bus.push(Route.Main, {
      kind: "llm.tool_call",
      contextId: "turn-1",
      timestampMs: Date.now(),
      toolId: "t1",
      toolName: "consult_knowledge",
      toolArgs: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    session.bus.push(Route.Critical, {
      kind: "interrupt.detected",
      contextId: "turn-1",
      timestampMs: Date.now(),
      source: "vad",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(socket.json()).toContainEqual({
      type: "tool_call_failed", turnId: "turn-1", toolId: "t1", toolName: "consult_knowledge",
    });
    expect(socket.json().some((m) => m.type === "audio_clear")).toBe(true);
  });
});

describe("edge client playout progress", () => {
  interface ProgressPacket {
    contextId: string;
    playedOutMs: number;
    complete: boolean;
  }

  function sessionCapturingProgress(progress: ProgressPacket[]): VoiceAgentSession {
    const bus = new PipelineBusImpl();
    bus.on("tts.playout_progress", (p) => {
      progress.push(p as unknown as ProgressPacket);
    });
    return withMediaPlane({
      bus,
      async start() {
        void bus.start();
      },
      async close() {
        bus.stop();
      },
      on() {},
      off() {},
      requestClientInterrupt() {},
      noteSessionStart() {},
    }) as unknown as VoiceAgentSession;
  }

  it("maps a client playout_progress message onto a tts.playout_progress bus packet", async () => {
    const progress: ProgressPacket[] = [];
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => sessionCapturingProgress(progress),
    });
    waitForReady(socket);

    socket.emit(
      JSON.stringify({ type: "playout_progress", contextId: "assistant-turn", playedOutMs: 1280 }),
    );
    socket.emit(
      JSON.stringify({ type: "playout_progress", contextId: "assistant-turn", playedOutMs: 2400, complete: true }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(progress).toEqual([
      { kind: "tts.playout_progress", contextId: "assistant-turn", playedOutMs: 1280, complete: false, timestampMs: expect.any(Number) },
      { kind: "tts.playout_progress", contextId: "assistant-turn", playedOutMs: 2400, complete: true, timestampMs: expect.any(Number) },
    ]);
  });

  it("rejects a playout_progress message without a numeric playedOutMs", async () => {
    const progress: ProgressPacket[] = [];
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => sessionCapturingProgress(progress),
    });
    waitForReady(socket);

    socket.emit(JSON.stringify({ type: "playout_progress", contextId: "assistant-turn" }));
    await new Promise((r) => setTimeout(r, 20));

    expect(progress).toHaveLength(0);
    expect(socket.json().some((m) => m.type === "error" && m.category === "invalid_input")).toBe(true);
  });
});

describe("edge background audio", () => {
  it("mixes the bed into the wire audio while the recorder keeps the clean track", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    const recorded: Int16Array[] = [];
    const rec: EdgeRecorder = {
      onUserAudio() {},
      onAssistantAudio(_contextId: string, audio: Uint8Array) {
        recorded.push(new Int16Array(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength)));
      },
      finalize() {},
    };
    const bus = new PipelineBusImpl();
    const session = {
      bus,
      async start() {
        void bus.start();
      },
      async close() {
        bus.stop();
      },
      on() {},
      off() {},
      requestClientInterrupt() {},
      noteSessionStart() {},
    } as unknown as VoiceAgentSession;

    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => session,
      recorder: rec,
      backgroundAudio: {
        ambient: { pcm: new Int16Array(160).fill(2000), sampleRateHz: 16000, gain: 0.5 },
        duckWhileSpeaking: 0.5,
        fadeMs: 0,
      },
    });
    waitForReady(socket);

    bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "bg-turn",
      timestampMs: Date.now(),
      audio: pcm16SamplesToBytes(new Int16Array(4)),
      sampleRateHz: 16000,
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(recorded).toHaveLength(1);
    expect(Array.from(recorded[0]!)).toEqual([0, 0, 0, 0]);

    const binary = socket.sent.find((d): d is Uint8Array => d instanceof Uint8Array);
    expect(binary).toBeDefined();
    const wireSamples = new Int16Array(binary!.buffer.slice(binary!.byteOffset + (binary!.byteLength - 8)));
    expect(Array.from(wireSamples)).toEqual([500, 500, 500, 500]);
  });
});

describe("edge turn metrics (LDT-18 parity)", () => {
  it("emits a populated metrics message once client-reported playout completes", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    let capturedSession: FakeVoiceAgentSession | undefined;
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => {
        capturedSession = fakeSession();
        return capturedSession;
      },
    });
    waitForReady(socket);
    const session = capturedSession!;

    const speechEndMs = Date.now();
    session.bus.push(Route.Main, {
      kind: "vad.speech_ended",
      contextId: "metrics-turn",
      timestampMs: speechEndMs,
    });
    session.bus.push(Route.Main, {
      kind: "stt.result",
      contextId: "metrics-turn",
      timestampMs: speechEndMs + 200,
      text: "hello",
      confidence: 0.95,
    });
    session.bus.push(Route.Main, {
      kind: "llm.delta",
      contextId: "metrics-turn",
      timestampMs: speechEndMs + 500,
      text: "hi there.",
    });
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "metrics-turn",
      timestampMs: speechEndMs + 700,
      audio: pcm16SamplesToBytes(new Int16Array(640).fill(1000)),
      sampleRateHz: 16000,
    });
    session.fireTurnLatency({
      tsMs: speechEndMs + 700,
      turnId: "metrics-turn",
      ttfaMs: 700,
      anchor: "speech_end",
      llmTtftMs: 500,
      textAggregationMs: 0,
      ttsTtfbMs: 200,
      unattributedMs: 0,
      fillerUsed: false,
      backchannelUsed: false,
    });

    socket.emit(
      JSON.stringify({ type: "playout_progress", contextId: "metrics-turn", playedOutMs: 1200 }),
    );
    socket.emit(
      JSON.stringify({ type: "playout_progress", contextId: "metrics-turn", playedOutMs: 1200, complete: true }),
    );
    await new Promise((r) => setTimeout(r, 20));

    const metrics = socket.json().find((m) => m.type === "metrics");
    expect(metrics).toMatchObject({
      type: "metrics",
      turnId: "metrics-turn",
      correlationId: "metrics-turn",
      llmTtftMs: 500,
      ttsTtfbMs: 200,
    });
    expect(typeof (metrics as { ttfaMs?: number }).ttfaMs).toBe("number");
    expect((metrics as { firstAudioPlayedMs?: number }).firstAudioPlayedMs).toBeGreaterThan(0);
    expect((metrics as { lastAudioPlayedMs?: number }).lastAudioPlayedMs).toBeGreaterThan(0);
    for (const field of CORE_METRICS_FIELDS) expect(metrics).toHaveProperty(field);
  });

  it("records metrics.unmeasured_turn instead of a zero-filled row for a text-only turn (tts.end floor, no turn_latency)", async () => {
    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    let capturedSession: FakeVoiceAgentSession | undefined;
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => {
        capturedSession = fakeSession();
        return capturedSession;
      },
    });
    waitForReady(socket);
    const session = capturedSession!;

    const unmeasured: unknown[] = [];
    session.bus.on("metric.conversation", (pkt) => {
      const metric = pkt as ConversationMetricPacket;
      if (metric.name === "metrics.unmeasured_turn") unmeasured.push(metric);
    });

    const textReadyMs = Date.now();
    session.bus.push(Route.Main, {
      kind: "llm.delta",
      contextId: "text-turn",
      timestampMs: textReadyMs,
      text: "hi there",
    });
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "text-turn",
      timestampMs: textReadyMs + 350,
      audio: pcm16SamplesToBytes(new Int16Array(640).fill(1000)),
      sampleRateHz: 16000,
    });
    session.bus.push(Route.Main, {
      kind: "tts.end",
      contextId: "text-turn",
      timestampMs: textReadyMs + 400,
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(socket.json().find((m) => m.type === "metrics")).toBeUndefined();
    expect(unmeasured).toMatchObject([{ contextId: "text-turn" }]);
  });
});

describe("edge dispatch-mode audit", () => {
  interface RecordedOn {
    kind: string;
    isAsync: boolean;
    mode: { concurrent?: true; serial?: true } | undefined;
  }

  function auditBus(): { bus: VoiceAgentSession["bus"]; registrations: RecordedOn[] } {
    const inner = new PipelineBusImpl();
    const registrations: RecordedOn[] = [];
    const bus: VoiceAgentSession["bus"] = {
      push: (...args: unknown[]) => (inner.push as (...a: unknown[]) => void)(...args),
      on: (kind: string, handler: (...a: unknown[]) => unknown, mode?: RecordedOn["mode"]) => {
        registrations.push({
          kind,
          isAsync: (handler as { constructor: { name: string } }).constructor.name === "AsyncFunction",
          mode,
        });
        return (inner.on as (...a: unknown[]) => () => void)(kind, handler, mode);
      },
      start: () => inner.start(),
      stop: () => inner.stop(),
      get allPackets() {
        return inner.allPackets;
      },
    } as unknown as VoiceAgentSession["bus"];
    return { bus, registrations };
  }

  it("registers every handler as sync or concurrent — never an unmoded/serial await", async () => {
    const { bus, registrations: recorded } = auditBus();
    const session = {
      bus,
      committedTranscript: () => [],
      async start() {
        void bus.start();
      },
      async close() {
        bus.stop();
      },
      on() {},
      off() {},
      requestClientInterrupt() {},
      noteSessionStart() {},
    } as unknown as VoiceAgentSession;

    const socket = new FakeSocket();
    const scheduler = new ManualScheduler();
    await runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws?sessionId=s1"), {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => session,
    });
    waitForReady(socket);

    expect(recorded.length).toBeGreaterThan(0);
    const offenders = recorded.filter((r) => r.isAsync && r.mode?.concurrent !== true);
    expect(offenders.map((o) => o.kind)).toEqual([]);
  });
});
