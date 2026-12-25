import { onTestFinished } from "vitest";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { PipelineBusImpl } from "@kuralle-syrinx/core";

export type JsonMessage = Record<string, unknown>;

export interface ProviderScript {
  connect?: (socket: WebSocket) => void;
  audio?: (socket: WebSocket, connection: number) => void;
  control?: (socket: WebSocket, message: JsonMessage) => void;
}

export interface ProviderServer {
  endpointUrl: string;
  urls: string[];
  authHeaders: Array<string | undefined>;
  sockets: WebSocket[];
  audio: Uint8Array[];
  control: JsonMessage[];
}

export async function createProviderServer(path: string, script: ProviderScript = {}): Promise<ProviderServer> {
  const server = await new Promise<WebSocketServer>((resolve) => {
    const next: WebSocketServer = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => resolve(next));
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  const state: ProviderServer = {
    endpointUrl: `ws://127.0.0.1:${address.port}${path}`,
    urls: [],
    authHeaders: [],
    sockets: [],
    audio: [],
    control: [],
  };
  server.on("connection", (socket, request) => {
    state.urls.push(request.url ?? "");
    state.authHeaders.push(request.headers.authorization);
    const connection = state.sockets.push(socket);
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        state.audio.push(new Uint8Array(data as Buffer));
        script.audio?.(socket, connection);
        return;
      }
      const message = JSON.parse(data.toString()) as JsonMessage;
      state.control.push(message);
      script.control?.(socket, message);
    });
    script.connect?.(socket);
  });
  return state;
}

export function startBus(plugin: { close(): Promise<void> }): { bus: PipelineBusImpl; stop: () => Promise<void> } {
  const bus = new PipelineBusImpl();
  const started = bus.start();
  let stopped: Promise<void> | undefined;
  const shutDown = async (): Promise<void> => {
    await plugin.close();
    bus.stop();
    await started;
  };
  const stop = (): Promise<void> => (stopped ??= shutDown());
  onTestFinished(stop);
  return { bus, stop };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitUntil(predicate: () => boolean, attempts = 100): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for test condition");
}

export function waitFor(items: readonly unknown[], count = 1): Promise<void> {
  return waitUntil(() => items.length >= count, 50);
}
