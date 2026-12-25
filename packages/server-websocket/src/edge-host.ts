import type { Scheduler, VoiceAgentSession } from "@kuralle-syrinx/core";
import type { ManagedSocket } from "@kuralle-syrinx/ws";
import {
  createWorkersInboundSocket,
  type WorkersDurableObjectWebSocketContext,
  type WorkersInboundSocketController,
} from "@kuralle-syrinx/ws/workers";
import { resolveLimits, sanitizeSessionId, sessionIdFromUrl, type ConnectionLimits } from "./connection.js";
import type { BackgroundAudioConfig } from "./background-audio.js";
import type { SessionStore } from "./session-store.js";
import type { TelephonyProtocolOptions } from "./telephony-protocol.js";

export interface EdgeUpgrade {
  readonly response: Response;
  readonly controller?: WorkersInboundSocketController;
}

export interface EdgeTelephonyOptions {
  readonly sessionStore: SessionStore;
  readonly createSession: (request: Request) => VoiceAgentSession | Promise<VoiceAgentSession>;
  readonly scheduler?: Scheduler;
  readonly engineSampleRateHz?: number;
  readonly backgroundAudio?: BackgroundAudioConfig;
  readonly backgroundIdleFrameMs?: number;
  readonly resumeWindowMs?: number;
  readonly keepAliveIntervalMs?: number;
  readonly idleTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
}

export function upgradeEdgeSocket(
  run: (socket: ManagedSocket) => Promise<void>,
  ctx?: WorkersDurableObjectWebSocketContext,
): EdgeUpgrade {
  const { socket, response, controller } = createWorkersInboundSocket(ctx);
  void run(socket);
  return { response, controller };
}

export function edgeTelephonyConnection<TStart>(
  socket: ManagedSocket,
  request: Request,
  options: EdgeTelephonyOptions,
): { readonly limits: ConnectionLimits; readonly protocolOptions: TelephonyProtocolOptions<TStart> } {
  const limits = resolveLimits(options, { maxSessionDurationMs: 0 });
  return {
    limits,
    protocolOptions: {
      socket,
      sessionId: sanitizeSessionId(sessionIdFromUrl(request.url)),
      maxBufferedAmountBytes: limits.maxBufferedAmountBytes,
      engineSampleRateHz: options.engineSampleRateHz ?? 16_000,
      outboundFrameDurationMs: 20,
      maxQueuedOutputAudioMs: 60_000,
      backgroundAudio: options.backgroundAudio,
      backgroundIdleFrameMs: options.backgroundIdleFrameMs ?? 200,
      onStop: () => socket.dispose(),
    },
  };
}
