import type { IncomingMessage } from "node:http";
import type { AudioMode } from "@kuralle-syrinx/core";
import { BrowserProtocol } from "./browser-protocol.js";
import { sanitizeSessionId, sessionIdFromUrl } from "./connection.js";
import { serveNodeTransport, type NodeTransportOptions, type NodeTransportServer } from "./node-host.js";
import { InMemorySessionStore, type SessionStore } from "./session-store.js";
import { positiveInteger } from "./transport-helpers.js";

export { CallRefusedError } from "./call-refused.js";
export * from "./twilio.js";
export * from "./telnyx.js";
export * from "./smartpbx.js";
export * from "./session-store.js";
export { validateTwilioSignature } from "./twilio-auth.js";
export {
  buildTwilioSendDigits,
  buildTelnyxSendDtmf,
  buildTwilioTransfer,
  buildTelnyxTransfer,
  dispatchTwilioCommand,
  dispatchTelnyxCommand,
  resolveTransferSummary,
  type TwilioSendDigitsCommand,
  type TelnyxSendDtmfCommand,
  type TwilioTransferCommand,
  type TelnyxTransferCommand,
  type TwilioRestCredentials,
  type TelnyxRestCredentials,
  type RescueOptions,
  type WarmTransferSummarizer,
  type FetchLike,
} from "./carrier-commands.js";
export {
  createTransferDesk,
  type TransferDesk,
  type TransferDeskLink,
  type TransferDeskOptions,
} from "./transfer-desk.js";
export { wireCarrierControl, type CarrierControlOptions } from "./wire-carrier-control.js";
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
export {
  BackgroundAudioMixer,
  wireBackgroundThinking,
  wireBackgroundBackchannel,
  wireBackgroundAudio,
  type BackgroundAudioConfig,
  type BackgroundAudioSource,
} from "./background-audio.js";
export { buildPlaceholderBackchannelCues } from "./backchannel-cue-fixtures.js";
export { installGracefulShutdown, type GracefulClosable } from "./websocket-lifecycle.js";

export type { GracefulCloseOptions } from "./node-host.js";

export interface VoiceWebSocketServerOptions extends NodeTransportOptions {
  readonly sessionId?: (request: IncomingMessage) => string;
  readonly contextId?: () => string;
  readonly resumeWindowMs?: number;
  readonly rawBinaryInput?: boolean;
  readonly binaryAudioEnvelope?: boolean;
  readonly browserOpusDownlink?: boolean;
  readonly audioMode?: AudioMode;
  readonly sessionStore?: SessionStore;
  readonly authorize?: (request: IncomingMessage) => boolean | Promise<boolean>;
}

export type VoiceWebSocketServer = NodeTransportServer;

export function createVoiceWebSocketServer(options: VoiceWebSocketServerOptions): Promise<VoiceWebSocketServer> {
  const sessionStore = options.sessionStore ?? new InMemorySessionStore();
  return serveNodeTransport(options, {
    path: "/ws",
    sessionStore,
    authorize: options.authorize,
    createProtocol: (socket, request, limits) =>
      new BrowserProtocol({
        ...options,
        socket,
        limits,
        sessionStore,
        sessionId: sanitizeSessionId(options.sessionId?.(request) ?? sessionIdFromUrl(request.url)),
        inputSampleRateHz: positiveInteger(options.inputSampleRateHz) ?? 16_000,
        outputSampleRateHz: positiveInteger(options.outputSampleRateHz) ?? 16_000,
        playout: {
          mode: "paced",
          frameDurationMs: positiveInteger(options.outboundFrameDurationMs) ?? 20,
          maxQueuedMs: positiveInteger(options.maxQueuedOutputAudioMs) ?? 60_000,
        },
      }),
  });
}
