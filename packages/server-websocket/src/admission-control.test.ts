import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { VoiceAgentSession } from "@kuralle-syrinx/core";
import {
  createSmartPbxMediaStreamServer,
  createTelnyxMediaStreamServer,
  createTwilioMediaStreamServer,
  createVoiceWebSocketServer,
  type VoiceWebSocketServer,
  type VoiceWebSocketServerOptions,
} from "./index.js";
import { TRANSPORT_ADMISSION_REJECTED_METRIC } from "./websocket-upgrade.js";
import {
  openBrowserClientAndReadReady,
  openSocket,
  registerHttpServer,
  registerServer,
  registerSocket,
  setupTransportTestCleanup,
  startLoopbackTransportServer,
  waitForClose,
  waitForCondition,
} from "./test-helpers.js";

setupTransportTestCleanup();

type SharedOptions = Pick<
  VoiceWebSocketServerOptions,
  "server" | "createSession" | "maxConcurrentSessions" | "maxConcurrentSessionsScope" | "onTransportMetric"
>;
type CreateServer = (options: SharedOptions) => Promise<VoiceWebSocketServer>;

const createSession = (): VoiceAgentSession => new VoiceAgentSession({ plugins: {} });

async function startBrowserServer(options: Partial<VoiceWebSocketServerOptions>) {
  const { server, port } = await startLoopbackTransportServer(createVoiceWebSocketServer, { createSession, ...options });
  return { server, url: `ws://127.0.0.1:${String(port)}/ws` };
}

async function shareHttpServer(
  creators: readonly CreateServer[],
  options: Partial<SharedOptions> = {},
): Promise<{ httpServer: HttpServer; origin: string }> {
  const httpServer = registerHttpServer(createServer());
  for (const create of creators) registerServer(await create({ server: httpServer, createSession, ...options }));
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  return { httpServer, origin: `ws://127.0.0.1:${String((httpServer.address() as AddressInfo).port)}` };
}

async function openReady(url: string): Promise<WebSocket> {
  const [socket] = await openBrowserClientAndReadReady(url);
  return socket;
}

describe("WT-08 admission control and upgrade routing", () => {
  it("rejects connections beyond maxConcurrentSessions with 1013 and transport.admission_rejected", async () => {
    const metrics: string[] = [];
    const { server, url } = await startBrowserServer({
      maxConcurrentSessions: 2,
      onTransportMetric: (name) => metrics.push(name),
    });
    await openReady(url);
    await openReady(url);
    expect(server.wsServer.clients.size).toBe(2);

    expect(await waitForClose(await openSocket(url))).toBe(1013);
    expect(metrics).toContain(TRANSPORT_ADMISSION_REJECTED_METRIC);
  });

  it("allows a new connection after an admitted session disconnects", async () => {
    const { server, url } = await startBrowserServer({ maxConcurrentSessions: 1 });
    const first = await openReady(url);
    first.close();
    await waitForCondition(() => server.wsServer.clients.size === 0);
    expect((await openReady(url)).readyState).toBe(WebSocket.OPEN);
  });

  it("rejects an unauthorized upgrade with 4401 and admits an authorized one", async () => {
    const { url } = await startBrowserServer({
      authorize: (request) => new URL(request.url ?? "/", "http://x").searchParams.get("token") === "secret",
    });
    expect(await waitForClose(await openSocket(`${url}?token=wrong`))).toBe(4401);
    expect((await openReady(`${url}?token=secret`)).readyState).toBe(WebSocket.OPEN);
  });

  it("destroys sockets on unmatched upgrade paths when this router is the sole upgrade handler", async () => {
    const { origin } = await shareHttpServer([createVoiceWebSocketServer]);
    expect(await waitForClose(registerSocket(new WebSocket(`${origin}/unknown-path`)))).toBe(1006);
    expect((await openReady(`${origin}/ws`)).readyState).toBe(WebSocket.OPEN);
  });

  it("leaves unmatched upgrade paths for co-registered upgrade listeners on a shared HTTP server", async () => {
    const { httpServer, origin } = await shareHttpServer([createVoiceWebSocketServer]);
    const foreignConnections: WebSocket[] = [];
    const foreignServer = new WebSocketServer({ noServer: true });
    httpServer.on("upgrade", (request, socket, head) => {
      if (request.url !== "/foreign-ws") return;
      foreignServer.handleUpgrade(request, socket, head, (websocket) => foreignConnections.push(websocket));
    });

    const foreignClient = await openSocket(`${origin}/foreign-ws`);
    expect(foreignClient.readyState).toBe(WebSocket.OPEN);
    expect(foreignConnections).toHaveLength(1);
  });

  it("routes multiple provider websocket paths on a shared HTTP server without handshake cross-talk", async () => {
    const { origin } = await shareHttpServer([
      createTwilioMediaStreamServer,
      createTelnyxMediaStreamServer,
      createSmartPbxMediaStreamServer,
    ]);
    const clients = await Promise.all(["twilio", "telnyx", "media-stream"].map((path) => openSocket(`${origin}/${path}`)));
    expect(clients.map((client) => client.readyState)).toEqual([WebSocket.OPEN, WebSocket.OPEN, WebSocket.OPEN]);
    expect(await waitForClose(registerSocket(new WebSocket(`${origin}/random-scanner-path`)))).toBe(1006);
  });

  it("enforces a global shared-server cap when maxConcurrentSessionsScope is server", async () => {
    const metrics: string[] = [];
    const { origin } = await shareHttpServer([createTwilioMediaStreamServer, createTelnyxMediaStreamServer], {
      maxConcurrentSessions: 1,
      maxConcurrentSessionsScope: "server",
      onTransportMetric: (name) => metrics.push(name),
    });
    const first = await openSocket(`${origin}/twilio`);
    expect(first.readyState).toBe(WebSocket.OPEN);

    expect(await waitForClose(await openSocket(`${origin}/telnyx`))).toBe(1013);
    expect(metrics).toContain(TRANSPORT_ADMISSION_REJECTED_METRIC);
  });
});
