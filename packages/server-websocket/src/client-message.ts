import {
  Route,
  type TextToSpeechPlayoutProgressPacket,
  type TurnEpochMap,
  type UserTextReceivedPacket,
  type VoiceAgentSession,
} from "@kuralle-syrinx/core";
import { parseCodecCapability, type CodecCapabilityMessage } from "./browser-opus.js";
import { isRecord } from "./json-message.js";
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
  | { readonly type: "playout_progress"; readonly contextId?: string; readonly playedOutMs: number; readonly complete?: boolean }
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
      const progressContextId = message.contextId ?? currentContextId;
      if (progressContextId) {
        session.bus.push(Route.Main, {
          kind: "tts.playout_progress",
          contextId: progressContextId,
          timestampMs: Date.now(),
          playedOutMs: message.playedOutMs,
          complete: message.complete ?? false,
        } satisfies TextToSpeechPlayoutProgressPacket);
      }
      return currentContextId;
    }
    case "text": {
      const nextContextId = message.contextId ?? newContextId();
      session.bus.push(Route.Main, {
        kind: "turn.change",
        contextId: nextContextId,
        previousContextId: currentContextId,
        reason: "websocket_text_turn",
        timestampMs: Date.now(),
      });
      session.bus.push(Route.Main, {
        kind: "user.text_received",
        contextId: nextContextId,
        timestampMs: Date.now(),
        text: message.text,
      } satisfies UserTextReceivedPacket);
      return nextContextId;
    }
  }
}

export function parseClientMessage(value: unknown): ClientMessage {
  if (!isRecord(value)) throw new Error("Websocket JSON message must be an object");
  if (value.type === "ping") return { type: "ping" };
  if (value.type === "turn_change") return parseTurnChange(value);
  if (value.type === "codec_capability") return parseCodecCapability(value);
  if (value.type === "client_interrupt") {
    return {
      type: "client_interrupt",
      assistantContextId: optionalString(value.assistantContextId),
      contextId: optionalString(value.contextId),
    };
  }
  if (value.type === "playout_progress") {
    const playedOutMs = nonNegativeInteger(value.playedOutMs);
    if (playedOutMs === null) {
      throw new Error("Websocket playout_progress playedOutMs must be a non-negative integer");
    }
    return {
      type: "playout_progress",
      contextId: optionalString(value.contextId),
      playedOutMs,
      complete: typeof value.complete === "boolean" ? value.complete : undefined,
    };
  }
  if (value.type === "text") {
    const text = optionalString(value.text);
    if (!text) throw new Error("Websocket JSON text must be a non-empty string");
    return { type: "text", text, contextId: optionalString(value.contextId) };
  }
  if (value.type === "audio") {
    const audio = optionalString(value.audio);
    const sampleRateHz = positiveInteger(value.sampleRateHz);
    if (!audio) throw new Error("Websocket JSON audio must be a non-empty base64 string");
    if (!sampleRateHz) throw new Error("JSON websocket audio sampleRateHz must be a positive integer");
    return {
      type: "audio",
      audio,
      contextId: optionalString(value.contextId),
      sampleRateHz,
      sequence: nonNegativeInteger(value.sequence) ?? undefined,
    };
  }
  throw new Error("Unsupported client message type");
}

export function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return null;
  return value;
}

export function nonNegativeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
