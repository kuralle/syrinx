import {
  SyrinxBrowserClient,
  type ClientTransport,
  type ClientTransportHandlers,
  type SyrinxBrowserClientEvent,
} from "@kuralle-syrinx/browser-client";
import { Route, VoiceAgentSession } from "@kuralle-syrinx/core";
import { createVoiceWebSocketServer } from "@kuralle-syrinx/server-websocket";
import { runVoiceEdgeWebSocketConnection } from "@kuralle-syrinx/server-websocket/edge";
import { InMemorySessionStore } from "@kuralle-syrinx/server-websocket/session-store";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";
import { afterEach, describe, expect, it, vi } from "vitest";

const RATE = 16_000;
const FRAME_SAMPLES = 320;

function tone(amplitude: number): Uint8Array {
  const samples = Int16Array.from({ length: FRAME_SAMPLES }, (_, i) =>
    Math.round(amplitude * Math.sin((2 * Math.PI * 400 * i) / RATE)),
  );
  return new Uint8Array(samples.buffer);
}

function rms(bytes: Uint8Array): number {
  const samples = new Int16Array(bytes.slice().buffer);
  return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
}

class InProcessEdgeLink implements ClientTransport {
  connected = false;
  private client: ClientTransportHandlers = {};
  private onServerMessage: ((data: SocketData, isBinary: boolean) => void) | undefined;
  private onServerClose: ((code: number, reason: string) => void) | undefined;

  constructor(private readonly accept: (socket: ManagedSocket) => Promise<void>) {}

  setHandlers(handlers: ClientTransportHandlers): void {
    this.client = handlers;
  }

  connect(): void {
    this.connected = true;
    this.client.onOpen?.();
    void this.accept(this.serverSocket());
  }

  disconnect(code = 1000, reason = ""): void {
    this.connected = false;
    this.onServerClose?.(code, reason);
  }

  sendAudio(data: Uint8Array | ArrayBuffer): void {
    this.onServerMessage?.(data instanceof Uint8Array ? data : new Uint8Array(data), true);
  }

  sendJson(value: unknown): void {
    this.onServerMessage?.(JSON.stringify(value), false);
  }

  private serverSocket(): ManagedSocket {
    const link = this;
    return {
      get isOpen() {
        return link.connected;
      },
      keepAlivePing: () => {},
      verify: async () => link.connected,
      send: (data: SocketData) => {
        if (typeof data === "string") link.client.onMessage?.(data);
        else link.client.onAudio?.(new Uint8Array(data).buffer);
      },
      dispose: () => link.disconnect(),
      onOpen: () => {},
      onMessage: (handler: (data: SocketData, isBinary: boolean) => void) => {
        link.onServerMessage = handler;
      },
      onClose: (handler: (code: number, reason: string) => void) => {
        link.onServerClose = handler;
      },
      onError: () => {},
    };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connectToNode(session: VoiceAgentSession): Promise<SyrinxBrowserClient> {
  const server = await createVoiceWebSocketServer({
    host: "127.0.0.1",
    port: 0,
    resumeWindowMs: 0,
    contextId: () => "turn-first",
    createSession: () => session,
  });
  cleanups.push(() => server.close());
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected a TCP address");
  return new SyrinxBrowserClient({ url: `ws://127.0.0.1:${String(address.port)}/ws`, reconnect: false });
}

async function connectToEdge(session: VoiceAgentSession): Promise<SyrinxBrowserClient> {
  const sessionStore = new InMemorySessionStore();
  cleanups.push(() => sessionStore.clear());
  const transport = new InProcessEdgeLink((socket) =>
    runVoiceEdgeWebSocketConnection(socket, new Request("https://edge.test/ws"), {
      sessionStore,
      resumeWindowMs: 0,
      contextId: () => "turn-first",
      createSession: () => session,
    }),
  );
  return new SyrinxBrowserClient({ url: "ws://edge.test/ws", transport, reconnect: false });
}

describe.each([
  { host: "Node", connect: connectToNode },
  { host: "edge", connect: connectToEdge },
])("browser client over syrinx.audio.v2 against the $host host", ({ connect }) => {
  it("carries turn-tagged audio both ways through a real session", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const heard: Array<{ contextId: string; audio: Uint8Array }> = [];
    session.bus.on("stt.audio", (pkt) => {
      heard.push({ contextId: pkt.contextId, audio: pkt.audio });
    });
    const client = await connect(session);
    cleanups.push(() => client.close());
    const events: SyrinxBrowserClientEvent[] = [];
    client.on((event) => events.push(event));
    const messages = () => events.flatMap((event) => (event.type === "message" ? [event.message] : []));
    const played = () => events.flatMap((event) => (event.type === "audio" ? [event] : []));

    client.connect();
    client.sendAudioPcm(tone(8_000), RATE);
    client.sendAudioPcm(tone(8_000), RATE, { contextId: "turn-user" });
    client.sendAudioPcm(tone(8_000), RATE, { contextId: "turn-user" });

    await vi.waitFor(() => expect(heard).toHaveLength(3), { timeout: 3_000 });
    expect(heard.map((frame) => frame.contextId)).toEqual(["turn-first", "turn-user", "turn-user"]);
    expect(heard.map((frame) => frame.audio.byteLength)).toEqual([640, 640, 640]);
    expect(rms(heard[2]!.audio)).toBeGreaterThan(3_000);
    expect(messages()[0]).toMatchObject({ type: "ready", turnId: "turn-first", audio: { binaryEnvelope: "syrinx.audio.v2" } });

    for (const contextId of ["turn-user", "turn-assistant"]) {
      for (let i = 0; i < 3; i += 1) {
        session.bus.push(Route.Media, {
          kind: "tts.audio",
          contextId,
          timestampMs: Date.now(),
          audio: tone(8_000),
          sampleRateHz: RATE,
        });
      }
    }

    await vi.waitFor(() => expect(played().filter((event) => event.metadata?.contextId === "turn-assistant").length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    expect(new Set(played().map((event) => event.metadata?.contextId))).toEqual(new Set(["turn-user", "turn-assistant"]));
    expect(rms(new Uint8Array(played().at(-1)!.data))).toBeGreaterThan(3_000);
    expect(messages().flatMap((message) => (message.type === "turn_change" ? [message.turnId] : []))).toEqual(["turn-assistant"]);
    expect(messages().filter((message) => message.type === "error")).toEqual([]);
  });
});
