import type { Server as HttpServer } from "node:http";
import { afterEach } from "vitest";
import WebSocket from "ws";
import {
  VoiceAgentSession,
  type ConversationMetricPacket,
  type RecordAssistantAudioPacket,
  type UserAudioReceivedPacket,
} from "@kuralle-syrinx/core";
import { collectPackets } from "@kuralle-syrinx/core/testing";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";

const DEFAULT_CONDITION_TIMEOUT_MS = 5000;
const HTTP_SERVER_CLOSE_FALLBACK_MS = 500;

function closeHttpServerBounded(httpServer: HttpServer): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
  httpServer.closeAllConnections();
  return Promise.race([closed, sleep(HTTP_SERVER_CLOSE_FALLBACK_MS)]);
}

interface ClosableServer {
  close(): Promise<void>;
}

const activeServers: ClosableServer[] = [];
const activeHttpServers: HttpServer[] = [];
const activeSockets: WebSocket[] = [];

export function registerServer<T extends ClosableServer>(server: T): T {
  activeServers.push(server);
  return server;
}

interface LoopbackTransportHandle extends ClosableServer {
  address(): ReturnType<HttpServer["address"]>;
}

interface StartedLoopbackTransport<T extends LoopbackTransportHandle> {
  readonly server: T;
  readonly port: number;
}

export async function startLoopbackTransportServer<
  Options extends { port?: number; host?: string },
  T extends LoopbackTransportHandle,
>(create: (options: Options) => Promise<T>, options: Options): Promise<StartedLoopbackTransport<T>> {
  const server = registerServer(await create({ ...options, port: 0, host: "127.0.0.1" }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  if (address.address !== "127.0.0.1") {
    throw new Error(`Expected transport server bound to 127.0.0.1, got ${address.address}`);
  }
  return { server, port: address.port };
}

export function registerHttpServer(server: HttpServer): HttpServer {
  activeHttpServers.push(server);
  return server;
}

export function registerSocket(socket: WebSocket): WebSocket {
  activeSockets.push(socket);
  return socket;
}

export function setupTransportTestCleanup(): void {
  afterEach(async () => {
    await Promise.all(activeSockets.splice(0).map((socket) => {
      if (socket.readyState === WebSocket.CLOSED) return undefined;
      const closed = new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
      });
      if (socket.readyState !== WebSocket.CLOSING) socket.terminate();
      return closed;
    }));
    await Promise.all(activeServers.splice(0).map((server) => server.close()));
    await Promise.all(activeHttpServers.splice(0).map(closeHttpServerBounded));
  });
}

export async function openSocket(url: string, options?: WebSocket.ClientOptions): Promise<WebSocket> {
  const socket = registerSocket(new WebSocket(url, options));
  await new Promise<void>((resolveOpen, reject) => {
    socket.once("open", resolveOpen);
    socket.once("error", reject);
  });
  return socket;
}

export async function openBrowserClientAndReadReady(url: string): Promise<[WebSocket, any]> {
  const socket = registerSocket(new WebSocket(url));
  return [socket, await readJsonMatching(socket, (message) => message.type === "ready")];
}

export async function readJsonMatching(
  socket: WebSocket,
  predicate: (message: any) => boolean,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.off("message", onMessage);
      socket.off("close", onClose);
      socket.off("error", onError);
    };
    const onMessage = (data: WebSocket.RawData, isBinary: boolean): void => {
      if (isBinary) return;
      const message = JSON.parse(data.toString()) as unknown;
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("Socket closed before matching JSON message"));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
    socket.once("error", onError);
  });
}

export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = DEFAULT_CONDITION_TIMEOUT_MS,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

export function waitForClose(socket: WebSocket): Promise<number> {
  if (socket.readyState === WebSocket.CLOSED) {
    return Promise.resolve(1006);
  }
  return new Promise<number>((resolve) => {
    let done = false;
    const finish = (code: number): void => {
      if (!done) {
        done = true;
        resolve(code);
      }
    };
    socket.on("close", (code) => finish(code));
    socket.on("error", () => finish(1006));
  });
}

type StartMessage = Record<string, unknown>;

export function twilioStart(encoding = "audio/x-mulaw", sampleRate = 8000): StartMessage {
  return {
    event: "start",
    streamSid: "MZ1",
    start: { streamSid: "MZ1", callSid: "CA1", mediaFormat: { encoding, sampleRate, channels: 1 } },
  };
}

export function telnyxStart(encoding = "PCMU", sampleRate = 8000): StartMessage {
  return {
    event: "start",
    stream_id: "s1",
    start: { stream_id: "s1", call_control_id: "cc1", media_format: { encoding, sample_rate: sampleRate, channels: 1 } },
  };
}

export class FakeSocket implements ManagedSocket {
  isOpen = true;
  disposed = false;
  bufferedAmount = 0;
  closed: { readonly code: number; readonly reason: string } | null = null;
  readonly sent: SocketData[] = [];
  readonly #messageHandlers: Array<(data: SocketData, isBinary: boolean) => void> = [];
  readonly #closeHandlers: Array<(code: number, reason: string) => void> = [];
  readonly #errorHandlers: Array<(err: Error) => void> = [];

  send(data: SocketData): void {
    this.sent.push(data);
  }
  keepAlivePing(): void {}
  async verify(): Promise<boolean> {
    return this.isOpen;
  }
  dispose(): void {
    this.disposed = true;
    this.close(1000, "disposed");
  }
  close(code: number, reason: string): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closed = { code, reason };
    for (const handler of this.#closeHandlers) handler(code, reason);
  }
  onOpen(): void {}
  onMessage(handler: (data: SocketData, isBinary: boolean) => void): void {
    this.#messageHandlers.push(handler);
  }
  onClose(handler: (code: number, reason: string) => void): void {
    this.#closeHandlers.push(handler);
  }
  onError(handler: (err: Error) => void): void {
    this.#errorHandlers.push(handler);
  }

  emit(message: unknown): void {
    const binary = message instanceof Uint8Array;
    const data = binary || typeof message === "string" ? message : JSON.stringify(message);
    for (const handler of this.#messageHandlers) handler(data as SocketData, binary);
  }
  fail(err = new Error("connection reset")): void {
    for (const handler of this.#errorHandlers) handler(err);
  }
  json(name?: string): any[] {
    return this.sent
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => JSON.parse(entry))
      .filter((message) => name === undefined || message.event === name || message.type === name);
  }
  binary(): Uint8Array[] {
    return this.sent.filter((entry): entry is Uint8Array => typeof entry !== "string");
  }
}

export interface ObservedSession {
  readonly session: VoiceAgentSession;
  readonly received: UserAudioReceivedPacket[];
  readonly metrics: ConversationMetricPacket[];
  readonly recording: RecordAssistantAudioPacket[];
}

export function observedSession(): ObservedSession {
  const session = new VoiceAgentSession({ plugins: {} });
  return {
    session,
    received: collectPackets(session.bus, "user.audio_received"),
    metrics: collectPackets(session.bus, "metric.conversation"),
    recording: collectPackets(session.bus, "record.assistant_audio"),
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
