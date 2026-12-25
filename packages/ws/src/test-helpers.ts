import { onTestFinished } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { RetryConfig } from "@kuralle-syrinx/core";

import {
  WebSocketConnection,
  type ManagedSocket,
  type SocketData,
  type WebSocketConnectionOptions,
} from "./index.js";
import type { WebSocketEventLike, WebSocketLike } from "./web-socket.js";

export const FAST_RETRY: RetryConfig = { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 40 };

export async function createServer(
  onConnection: (socket: WebSocket) => void = () => {},
): Promise<{ url: string; server: WebSocketServer }> {
  const server = await new Promise<WebSocketServer>((resolve) => {
    const next: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => resolve(next));
  });
  onTestFinished(() => stopServer(server));
  server.on("connection", onConnection);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  return { url: `ws://127.0.0.1:${address.port}/`, server };
}

export function stopServer(server: WebSocketServer): Promise<void> {
  return new Promise((resolve) => {
    for (const client of server.clients) client.terminate();
    server.close(() => resolve());
  });
}

export function createConnection(
  options: Partial<WebSocketConnectionOptions> & Pick<WebSocketConnectionOptions, "socketFactory">,
): WebSocketConnection {
  const conn = new WebSocketConnection({
    url: () => "ws://example.test",
    retry: FAST_RETRY,
    onMessage: () => {},
    ...options,
  });
  onTestFinished(() => conn.close());
  return conn;
}

export function silentSocket(): ManagedSocket {
  return {
    isOpen: false,
    send: () => {},
    keepAlivePing: () => {},
    verify: async () => false,
    dispose: () => {},
    onOpen: () => {},
    onMessage: () => {},
    onClose: () => {},
    onError: () => {},
  };
}

export class FakeWebSocket implements WebSocketLike {
  binaryType = "blob";
  readonly sent: SocketData[] = [];
  private readonly listeners = new Map<string, Array<(event: WebSocketEventLike) => void>>();

  constructor(public readyState = 0) {}

  send(data: string | ArrayBufferView | ArrayBuffer): void {
    this.sent.push(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
  }
  close(): void {
    this.readyState = 3;
    this.fire("close", { code: 1000, reason: "" });
  }
  drop(): void {
    this.readyState = 3;
    this.fire("close", { code: 1006, reason: "drop" });
  }
  addEventListener(type: string, listener: (event: WebSocketEventLike) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: WebSocketEventLike): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  fireOpen(): void {
    this.readyState = 1;
    this.fire("open", {});
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await delay(5);
  }
  throw new Error("Timed out waiting for condition");
}
