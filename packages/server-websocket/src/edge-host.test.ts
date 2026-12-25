import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionState, VoiceAgentSession, type ScheduledCallback, type Scheduler } from "@kuralle-syrinx/core";
import { decodeALawToPcm16, encodePcm16ToALaw, encodePcm16ToMuLaw } from "@kuralle-syrinx/core/audio";
import type { ManagedSocket } from "@kuralle-syrinx/ws";
import { createTelnyxEdgeWebSocketUpgrade, runTelnyxEdgeWebSocketConnection } from "./edge-telnyx.js";
import { createTwilioEdgeWebSocketUpgrade, runTwilioEdgeWebSocketConnection } from "./edge-twilio.js";
import { createVoiceEdgeWebSocketUpgrade, runVoiceEdgeWebSocketConnection, type EdgeRecorder } from "./edge.js";
import { InMemorySessionStore } from "./session-store.js";
import { FakeSocket, observedSession, sleep, waitForCondition } from "./test-helpers.js";
import { pushPacket } from "@kuralle-syrinx/core/testing";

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
    await cb?.();
  }
}

function workersSocket(): FakeSocket {
  const socket = new FakeSocket();
  return Object.assign(socket, { close: undefined, dispose: () => {
    socket.disposed = true;
    FakeSocket.prototype.close.call(socket, 1000, "disposed");
  } }) as FakeSocket;
}

const request = new Request("https://edge.test/ws?sessionId=s1");
const twilioStart = {
  event: "start",
  start: { streamSid: "MZ1", callSid: "CA1", mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
};
const telnyxStart = {
  event: "start",
  stream_id: "s1",
  start: { call_control_id: "cc1", media_format: { encoding: "PCMA", sample_rate: 8000, channels: 1 } },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("edge browser connection", () => {
  async function connect(options: Partial<Parameters<typeof runVoiceEdgeWebSocketConnection>[2]> = {}) {
    const socket = workersSocket();
    const scheduler = new ManualScheduler();
    const observed = observedSession();
    await runVoiceEdgeWebSocketConnection(socket, request, {
      sessionStore: new InMemorySessionStore(),
      scheduler,
      createSession: () => observed.session,
      ...options,
    });
    return { ...observed, socket, scheduler };
  }
  const KEEP_ALIVE = "voice.edge.keep_alive";

  it("names the session from the URL and lets the client pace PCM16", async () => {
    const { socket } = await connect();
    expect(socket.json("ready")).toMatchObject([{ sessionId: "s1", audio: { encoding: "pcm_s16le" } }]);
    expect(socket.json("ready")[0].audio).not.toHaveProperty("targetFrameDurationMs");
  });

  it("disposes a client that stays idle, but not one that keeps talking", async () => {
    const { socket, scheduler } = await connect({ idleTimeoutMs: 30, keepAliveIntervalMs: 1_000 });
    await sleep(45);
    socket.emit({ type: "ping" });
    await scheduler.fire(KEEP_ALIVE);
    expect(socket.disposed).toBe(false);
    await sleep(45);
    await scheduler.fire(KEEP_ALIVE);
    expect(socket.disposed).toBe(true);
    expect(socket.json("error")).toMatchObject([{ category: "idle_timeout" }]);
  });

  it("arms no heartbeat when the interval is zero", async () => {
    const { scheduler } = await connect({ keepAliveIntervalMs: 0 });
    expect(scheduler.tasks.has(KEEP_ALIVE)).toBe(false);
  });

  it("disposes the socket when the session cannot be created", async () => {
    const { socket } = await connect({ createSession: () => Promise.reject(new Error("create failed")) });
    expect(socket.disposed).toBe(true);
    expect(socket.json("error")).toMatchObject([{ component: "session", message: "create failed" }]);
  });

  it("records both tracks and finalizes once, even when an error and a close both fire", async () => {
    const recorder = { onUserAudio: vi.fn(), onAssistantAudio: vi.fn(), finalize: vi.fn() } satisfies EdgeRecorder;
    const { socket, session } = await connect({ recorder, rawBinaryInput: true });
    const spoken = new Uint8Array([5, 6]);
    socket.emit(new Uint8Array([1, 2]));
    pushPacket(session.bus, "tts.audio", "reply", { audio: spoken, sampleRateHz: 24_000 });
    await waitForCondition(() => recorder.onAssistantAudio.mock.calls.length === 1);
    expect(recorder.onUserAudio).toHaveBeenCalledWith(expect.any(String), new Uint8Array([1, 2]), 16_000);
    expect(recorder.onAssistantAudio).toHaveBeenCalledWith("reply", spoken, 24_000);
    socket.fail();
    socket.dispose();
    await waitForCondition(() => recorder.finalize.mock.calls.length > 0);
    expect(recorder.finalize).toHaveBeenCalledTimes(1);
    expect(recorder.finalize).toHaveBeenCalledWith({ sessionId: "s1", closedAtMs: expect.any(Number) });
  });

  it("never registers a bus handler that would stall the pipeline on an await", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const offenders: string[] = [];
    const on = session.bus.on.bind(session.bus) as (...args: unknown[]) => () => void;
    let registered = 0;
    session.bus.on = ((kind: string, handler: () => unknown, mode?: { concurrent?: true }) => {
      registered += 1;
      if (handler.constructor.name === "AsyncFunction" && !mode?.concurrent) offenders.push(kind);
      return on(kind, handler, mode);
    }) as typeof session.bus.on;
    await connect({
      createSession: () => {
        registered = 0;
        return session;
      },
    });
    expect(registered).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});

describe.each<[string, (socket: ManagedSocket, options: any) => Promise<void>, object, Uint8Array, string]>([
  ["Twilio", (socket, options) => runTwilioEdgeWebSocketConnection(socket, request, options), twilioStart,
    encodePcm16ToMuLaw(new Int16Array(160).fill(8000)), "twilio-CA1"],
  ["Telnyx", (socket, options) => runTelnyxEdgeWebSocketConnection(socket, request, options), telnyxStart,
    encodePcm16ToALaw(new Int16Array(160).fill(8000)), "telnyx-cc1"],
])("edge %s connection", (name, run, start, wire, contextId) => {
  async function call() {
    const socket = workersSocket();
    const observed = observedSession();
    await run(socket, { sessionStore: new InMemorySessionStore(), createSession: () => observed.session, keepAliveIntervalMs: 0 });
    socket.emit(start);
    socket.emit({ event: "media", media: { payload: Buffer.from(wire).toString("base64") } });
    await waitForCondition(() => observed.received.length === 1);
    return { ...observed, socket };
  }

  it("carries a call in the carrier's own codec", async () => {
    const { socket, session, received } = await call();
    expect(received[0]).toMatchObject({ contextId, sampleRateHz: 16_000 });
    expect(received[0]!.audio).toHaveLength(640);
    pushPacket(session.bus, "tts.audio", contextId, {
      sampleRateHz: 16_000,
      audio: new Uint8Array(new Int16Array(320).fill(5500).buffer),
    });
    await waitForCondition(() => socket.json("media").length === 1);
    const reply = Buffer.from(socket.json("media")[0].media.payload, "base64");
    expect(reply).toHaveLength(160);
    if (name === "Telnyx") expect(Math.abs(decodeALawToPcm16(reply)[80]! - 5500)).toBeLessThan(600);
    socket.dispose();
  });

  it("disposes the socket and closes the session on stop, leaking no provider connection", async () => {
    const { socket, session } = await call();
    socket.emit({ event: "stop" });
    expect(socket.disposed).toBe(true);
    await waitForCondition(() => session.state === SessionState.Closed);
  });
});

describe("edge upgrade", () => {
  it.each([
    ["browser", createVoiceEdgeWebSocketUpgrade, { type: "text", text: "hi", contextId: "t" }, "turn.change"],
    ["Twilio", createTwilioEdgeWebSocketUpgrade, { event: "dtmf", dtmf: { digit: "1" } }, "metric.conversation"],
    ["Telnyx", createTelnyxEdgeWebSocketUpgrade, { event: "dtmf", dtmf: { digit: "1" } }, "metric.conversation"],
  ] as const)("hands a hibernating Durable Object's %s events to the session", async (_name, upgrade, message, kind) => {
    const server = { readyState: 1, accept: vi.fn(), send: vi.fn(), close: vi.fn(), addEventListener: vi.fn() };
    const client = {};
    vi.stubGlobal("WebSocketPair", class {
      0 = client;
      1 = server;
    });
    vi.stubGlobal("Response", class {
      constructor(readonly body: null, readonly init: { status: number; webSocket: unknown }) {}
    });
    const { session } = observedSession();
    const seen: unknown[] = [];
    session.bus.on(kind, (pkt) => void seen.push(pkt));
    const acceptWebSocket = vi.fn();
    const { response, controller } = upgrade(
      request,
      { sessionStore: new InMemorySessionStore(), createSession: () => session, resumeWindowMs: 0 },
      { acceptWebSocket },
    );
    expect((response as unknown as { init: unknown }).init).toEqual({ status: 101, webSocket: client });
    expect(acceptWebSocket).toHaveBeenCalledWith(server);
    controller!.message(JSON.stringify(message));
    await waitForCondition(() => seen.length > 0);
    controller!.close(1000, "");
    await waitForCondition(() => session.state === SessionState.Closed);
  });
});
