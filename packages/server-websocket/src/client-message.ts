import {
  Route,
  type TextToSpeechPlayoutProgressPacket,
  type TurnEpochMap,
  type UserTextReceivedPacket,
  type VoiceAgentSession,
} from "@kuralle-syrinx/core";
import { parseCodecCapability, type CodecCapabilityMessage } from "./browser-opus.js";
import { isRecord } from "@kuralle-syrinx/core";
import { optionalString, requiredString } from "./json-message.js";
import { nonNegativeInteger, positiveInteger } from "./transport-helpers.js";
import { parseTurnChange, type TurnChangeMessage } from "./turn-epoch.js";

export interface ClientAudioMessage {
  readonly type: "audio";
  readonly audio: string;
  readonly contextId?: string;
  readonly sampleRateHz: number;
  readonly sequence?: number;
}

export type ClientControlMessage =
  | TurnChangeMessage
  | { readonly type: "text"; readonly text: string; readonly contextId?: string }
  | { readonly type: "client_interrupt"; readonly assistantContextId?: string; readonly contextId?: string }
  | { readonly type: "playout_progress"; readonly contextId?: string; readonly playedOutMs: number; readonly complete: boolean }
  | { readonly type: "ping" };

export type ClientMessage = ClientControlMessage | ClientAudioMessage | CodecCapabilityMessage;

export function applyControlMessage(
  session: VoiceAgentSession,
  message: ClientControlMessage,
  currentContextId: string,
  newContextId: () => string,
  turnEpochs: TurnEpochMap,
): string {
  switch (message.type) {
    case "ping":
      return currentContextId;
    case "turn_change":
      turnEpochs.register(message.turnEpoch, message.turnId);
      return currentContextId;
    case "client_interrupt": {
      const interruptedContextId = message.assistantContextId ?? message.contextId ?? currentContextId;
      if (interruptedContextId) session.requestClientInterrupt(interruptedContextId);
      return currentContextId;
    }
    case "playout_progress": {
      const contextId = message.contextId ?? currentContextId;
      if (contextId) {
        session.bus.push(Route.Main, {
          kind: "tts.playout_progress",
          contextId,
          timestampMs: Date.now(),
          playedOutMs: message.playedOutMs,
          complete: message.complete,
        } satisfies TextToSpeechPlayoutProgressPacket);
      }
      return currentContextId;
    }
    case "text": {
      const contextId = message.contextId ?? newContextId();
      changeTurn(session, contextId, currentContextId, "websocket_text_turn");
      session.bus.push(Route.Main, {
        kind: "user.text_received",
        contextId,
        timestampMs: Date.now(),
        text: message.text,
      } satisfies UserTextReceivedPacket);
      return contextId;
    }
  }
}

export function changeTurn(
  session: VoiceAgentSession,
  contextId: string,
  previousContextId: string,
  reason: string,
): void {
  if (contextId === previousContextId) return;
  session.bus.push(Route.Main, { kind: "turn.change", contextId, previousContextId, reason, timestampMs: Date.now() });
}

export function parseClientMessage(value: unknown): ClientMessage {
  if (!isRecord(value)) throw new Error("Websocket JSON message must be an object");
  const contextId = (field = "contextId"): string | undefined =>
    optionalString(value[field], `Websocket JSON ${field}`);
  switch (value.type) {
    case "ping":
      return { type: "ping" };
    case "turn_change":
      return parseTurnChange(value);
    case "codec_capability":
      return parseCodecCapability(value);
    case "client_interrupt":
      return {
        type: "client_interrupt",
        assistantContextId: contextId("assistantContextId"),
        contextId: contextId(),
      };
    case "playout_progress": {
      const { playedOutMs } = value;
      if (typeof playedOutMs !== "number" || !Number.isFinite(playedOutMs) || playedOutMs < 0) {
        throw new Error("playout_progress.playedOutMs must be a non-negative number");
      }
      return { type: "playout_progress", contextId: contextId(), playedOutMs, complete: value.complete === true };
    }
    case "text":
      return { type: "text", text: requiredString(value.text, "Websocket JSON text"), contextId: contextId() };
    case "audio": {
      const sampleRateHz = positiveInteger(value.sampleRateHz);
      if (sampleRateHz === null) throw new Error("JSON websocket audio sampleRateHz must be a positive integer");
      const sequence = value.sequence === undefined ? undefined : nonNegativeInteger(value.sequence);
      if (sequence === null) throw new Error("Websocket audio sequence must be a non-negative integer");
      return {
        type: "audio",
        audio: requiredString(value.audio, "Websocket JSON audio"),
        contextId: contextId(),
        sampleRateHz,
        sequence,
      };
    }
  }
  throw new Error("Unsupported client message type");
}
