import type { AudioMode, Scheduler, VoiceAgentSession } from "@kuralle-syrinx/core";
import type { ManagedSocket } from "@kuralle-syrinx/ws";
import type { WorkersDurableObjectWebSocketContext } from "@kuralle-syrinx/ws/workers";
import type { BackgroundAudioConfig } from "./background-audio.js";
import { BrowserProtocol } from "./browser-protocol.js";
import { resolveLimits, runConnection, sanitizeSessionId, sessionIdFromUrl } from "./connection.js";
import { upgradeEdgeSocket, type EdgeUpgrade } from "./edge-host.js";
import type { SessionStore } from "./session-store.js";
import { positiveInteger } from "./transport-helpers.js";

export { CallRefusedError } from "./call-refused.js";
export type { BackgroundAudioConfig, BackgroundAudioSource } from "./background-audio.js";
export {
  attachWebRtcSession,
  exchangeCloudflareRealtimeOffer,
  type CloudflareRealtimeAnswer,
  type CloudflareRealtimeOffer,
  type WebRtcHostOptions,
  type WebRtcPeerBridge,
  type WebRtcSessionHandle,
  WebRtcSessionHost,
} from "./webrtc-host.js";

export interface EdgeRecorder {
  onUserAudio(contextId: string, audio: Uint8Array, sampleRateHz: number): void;
  onAssistantAudio(contextId: string, audio: Uint8Array, sampleRateHz: number): void;
  finalize(meta: { sessionId: string; closedAtMs: number }): void | Promise<void>;
}

export interface VoiceEdgeWebSocketOptions {
  readonly createSession: (request: Request) => VoiceAgentSession | Promise<VoiceAgentSession>;
  readonly recorder?: EdgeRecorder;
  readonly sessionId?: (request: Request) => string;
  readonly contextId?: () => string;
  readonly inputSampleRateHz?: number;
  readonly outputSampleRateHz?: number;
  readonly startupTimeoutMs?: number;
  readonly maxSessionDurationMs?: number;
  readonly maxInboundMessageBytes?: number;
  readonly resumeWindowMs?: number;
  readonly keepAliveIntervalMs?: number;
  readonly idleTimeoutMs?: number;
  readonly rawBinaryInput?: boolean;
  readonly browserOpusDownlink?: boolean;
  readonly audioMode?: AudioMode;
  readonly backgroundAudio?: BackgroundAudioConfig;
  readonly sessionStore: SessionStore;
  readonly scheduler?: Scheduler;
}

export type VoiceEdgeWebSocketUpgrade = EdgeUpgrade;

export function createVoiceEdgeWebSocketResponse(
  request: Request,
  options: VoiceEdgeWebSocketOptions,
  ctx?: WorkersDurableObjectWebSocketContext,
): Response {
  return createVoiceEdgeWebSocketUpgrade(request, options, ctx).response;
}

export function createVoiceEdgeWebSocketUpgrade(
  request: Request,
  options: VoiceEdgeWebSocketOptions,
  ctx?: WorkersDurableObjectWebSocketContext,
): VoiceEdgeWebSocketUpgrade {
  return upgradeEdgeSocket((socket) => runVoiceEdgeWebSocketConnection(socket, request, options), ctx);
}

export async function runVoiceEdgeWebSocketConnection(
  socket: ManagedSocket,
  request: Request,
  options: VoiceEdgeWebSocketOptions,
): Promise<void> {
  const { recorder, scheduler, sessionStore } = options;
  const limits = resolveLimits(options);
  const inputSampleRateHz = positiveInteger(options.inputSampleRateHz) ?? 16_000;
  const outputSampleRateHz = positiveInteger(options.outputSampleRateHz) ?? 16_000;
  const sessionId = sanitizeSessionId(options.sessionId?.(request) ?? sessionIdFromUrl(request.url));
  await runConnection(
    {
      socket,
      limits,
      sessionStore,
      scheduler,
      timerPrefix: "voice.edge",
      onSession: (session, disposers) => {
        if (!recorder) return;
        disposers.push(
          session.bus.on("user.audio_received", ({ contextId, audio }) => {
            recorder.onUserAudio(contextId, audio, inputSampleRateHz);
          }),
          session.bus.on("tts.audio", ({ contextId, audio, sampleRateHz }) => {
            recorder.onAssistantAudio(contextId, audio, sampleRateHz);
          }),
        );
      },
      onTeardown: () => {
        if (!recorder) return;
        void Promise.resolve(recorder.finalize({ sessionId, closedAtMs: Date.now() })).catch(() => undefined);
      },
    },
    new BrowserProtocol({
      ...options,
      socket,
      sessionId,
      limits,
      inputSampleRateHz,
      outputSampleRateHz,
      playout: { mode: "client" },
    }),
    () => options.createSession(request),
  );
}
