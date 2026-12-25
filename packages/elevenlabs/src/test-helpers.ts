import { onTestFinished } from "vitest";
import { WebSocketServer } from "ws";
import { PipelineBusImpl } from "@kuralle-syrinx/core";

export type JsonMessage = Record<string, unknown>;

export interface ProviderScript {
  connect?: (send: (frame: JsonMessage) => void) => void;
  message?: ((send: (frame: JsonMessage) => void, message: JsonMessage) => void) | undefined;
}

export interface ProviderServer {
  endpointUrl: string;
  urls: string[];
  apiKeys: unknown[];
  received: JsonMessage[];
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
    apiKeys: [],
    received: [],
  };
  server.on("connection", (socket, request) => {
    state.urls.push(request.url ?? "");
    state.apiKeys.push(request.headers["xi-api-key"]);
    const send = (frame: JsonMessage): void => socket.send(JSON.stringify(frame));
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as JsonMessage;
      state.received.push(message);
      script.message?.(send, message);
    });
    script.connect?.(send);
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
