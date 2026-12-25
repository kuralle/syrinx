import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { VoiceAgentSession } from "@kuralle-syrinx/core";
import { createNodeInboundSocket, type NodeInboundSocket } from "@kuralle-syrinx/ws/node";
import { WebSocket, type WebSocketServer } from "ws";
import {
  resolveLimits,
  runConnection,
  type ConnectionLimits,
  type ConnectionProtocol,
} from "./connection.js";
import { InMemorySessionStore, type SessionStore } from "./session-store.js";
import type { TelephonyProtocolOptions } from "./telephony-protocol.js";
import type { BackgroundAudioConfig } from "./background-audio.js";
import { nonNegativeInteger, positiveInteger } from "./transport-helpers.js";
import { startWebSocketHeartbeat } from "./websocket-lifecycle.js";
import { TRANSPORT_ADMISSION_REJECTED_METRIC, createRoutedWebSocketServer } from "./websocket-upgrade.js";

export interface NodeTransportOptions {
  readonly server?: HttpServer;
  readonly port?: number;
  readonly host?: string;
  readonly path?: string;
  readonly createSession: (request: IncomingMessage) => VoiceAgentSession | Promise<VoiceAgentSession>;
  readonly inputSampleRateHz?: number;
  readonly outputSampleRateHz?: number;
  readonly outboundFrameDurationMs?: number;
  readonly maxQueuedOutputAudioMs?: number;
  readonly backgroundAudio?: BackgroundAudioConfig;
  readonly heartbeatIntervalMs?: number;
  readonly startupTimeoutMs?: number;
  readonly maxSessionDurationMs?: number;
  readonly maxBufferedAmountBytes?: number;
  readonly maxInboundMessageBytes?: number;
  readonly maxConcurrentSessions?: number;
  readonly maxConcurrentSessionsScope?: "path" | "server";
  readonly onTransportMetric?: (name: string) => void;
}

export interface GracefulCloseOptions {
  readonly graceful?: boolean;
  readonly drainDeadlineMs?: number;
}

export interface NodeTransportServer {
  readonly httpServer: HttpServer;
  readonly wsServer: WebSocketServer;
  address(): ReturnType<HttpServer["address"]>;
  close(opts?: GracefulCloseOptions): Promise<void>;
}

export interface NodeTransport {
  readonly path: string;
  readonly limits?: Partial<ConnectionLimits>;
  readonly sessionStore?: SessionStore;
  readonly authorize?: (request: IncomingMessage) => boolean | Promise<boolean>;
  createProtocol(socket: NodeInboundSocket, request: IncomingMessage, limits: ConnectionLimits): ConnectionProtocol;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_DRAIN_DEADLINE_MS = 10_000;
const CLOSE_GRACE_MS = 250;

export async function serveNodeTransport(
  options: NodeTransportOptions,
  transport: NodeTransport,
): Promise<NodeTransportServer> {
  const httpServer = options.server ?? createServer();
  const ownsListener = !options.server || typeof options.port === "number";
  const routed = createRoutedWebSocketServer(httpServer, options.path ?? transport.path, {
    maxConcurrentSessions: positiveInteger(options.maxConcurrentSessions) ?? undefined,
    maxConcurrentSessionsScope: options.maxConcurrentSessionsScope,
    onAdmissionRejected: () => options.onTransportMetric?.(TRANSPORT_ADMISSION_REJECTED_METRIC),
    authorize: transport.authorize,
  });
  const { wsServer } = routed;
  const sessionStore = transport.sessionStore ?? new InMemorySessionStore();
  const limits = resolveLimits(options, { keepAliveIntervalMs: 0, ...transport.limits });
  const heartbeatIntervalMs = nonNegativeInteger(options.heartbeatIntervalMs) ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const live = new Set<ConnectionProtocol>();

  wsServer.on("connection", (ws, request) => {
    const connectedAtMs = Date.now();
    const socket = createNodeInboundSocket(ws);
    const protocol = transport.createProtocol(socket, request, limits);
    void runConnection(
      {
        socket,
        limits,
        sessionStore,
        timerPrefix: "voice.node",
        connectedAtMs,
        onSession: (_session, disposers) => {
          startWebSocketHeartbeat(ws, heartbeatIntervalMs, disposers);
          live.add(protocol);
          disposers.push(() => live.delete(protocol));
        },
      },
      protocol,
      () => options.createSession(request),
    );
  });

  if (ownsListener) {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(options.port ?? 0, options.host, () => {
        httpServer.off("error", reject);
        resolve();
      });
    });
  }

  let closing = false;
  return {
    httpServer,
    wsServer,
    address: () => httpServer.address(),
    close: async (opts) => {
      if (closing) return;
      closing = true;
      if (opts?.graceful === true && live.size > 0) {
        const deadlineMs = Date.now() + (opts.drainDeadlineMs ?? DEFAULT_DRAIN_DEADLINE_MS);
        await Promise.allSettled([...live].map((protocol) => protocol.drainAndClose(deadlineMs)));
        await Promise.allSettled([...wsServer.clients].map((client) => waitForWebSocketClose(client, CLOSE_GRACE_MS)));
      }
      for (const client of wsServer.clients) client.terminate();
      for (const managed of await sessionStore.listAll()) {
        if (managed.closeTimer) clearTimeout(managed.closeTimer);
        await managed.session.close().catch(() => undefined);
      }
      await sessionStore.clear();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
      routed.detach();
      if (ownsListener) await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

export function serveNodeTelephony<TStart>(
  options: NodeTransportOptions & { readonly contextId?: (start: TStart) => string },
  path: string,
  createProtocol: (options: TelephonyProtocolOptions<TStart>) => ConnectionProtocol,
): Promise<NodeTransportServer> {
  return serveNodeTransport(options, {
    path,
    limits: { maxInboundMessageBytes: 256 * 1024, resumeWindowMs: 0 },
    createProtocol: (socket, _request, { maxBufferedAmountBytes }) =>
      createProtocol({
        socket,
        sessionId: crypto.randomUUID(),
        maxBufferedAmountBytes,
        engineSampleRateHz: positiveInteger(options.inputSampleRateHz) ?? 16_000,
        outboundFrameDurationMs: positiveInteger(options.outboundFrameDurationMs) ?? 20,
        maxQueuedOutputAudioMs: positiveInteger(options.maxQueuedOutputAudioMs) ?? 60_000,
        backgroundAudio: options.backgroundAudio,
        contextId: options.contextId,
      }),
  });
}

function waitForWebSocketClose(socket: WebSocket, fallbackMs: number): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, fallbackMs);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
