import type { Route, SttReconfigurePartial } from "@kuralle-syrinx/core";
import type { SocketData } from "@kuralle-syrinx/ws";

export type SttEvent =
  | {
      readonly type: "interim";
      readonly contextId: string;
      readonly text: string;
      readonly confidence?: number;
      readonly wordTimings?: unknown;
      readonly audioSeconds?: number;
    }
  | {
      readonly type: "final";
      readonly contextId: string;
      readonly text: string;
      readonly confidence?: number;
      readonly wordTimings?: unknown;
      readonly audioSeconds?: number;
      readonly speechFinal?: boolean;
      readonly language?: string;
      readonly provider?: Record<string, unknown>;
    }
  | {
      readonly type: "speech_started";
      readonly contextId?: string;
    }
  | {
      readonly type: "partial";
      readonly contextId?: string;
      readonly text: string;
      readonly wordTimings?: unknown;
    }
  | {
      readonly type: "eos_interim";
      readonly contextId?: string;
      readonly text: string;
    }
  | {
      readonly type: "eos_retracted";
      readonly contextId?: string;
    }
  | {
      readonly type: "error";
      readonly contextId?: string;
      readonly error: Error;
    }
  | {
      readonly type: "turn_complete";
      readonly contextId?: string;
      readonly text: string;
    }
  | {
      readonly type: "finalize_status";
      readonly contextId: string;
      readonly status: "pending" | "settled";
    }
  | { readonly type: "ignore" };

export interface SttProtocolHost {
  emit(event: SttEvent): void;
  reset(): void;
}

export interface SttWireProtocol {
  encodeFinalize(contextId: string): readonly SocketData[];
  encodeClose?(): readonly SocketData[];
  encodeAudio?(audio: Uint8Array): readonly SocketData[];
  onOpen?(): readonly SocketData[];
  encodeReconfigure?(partial: SttReconfigurePartial): readonly SocketData[];
  decode(data: SocketData, isBinary: boolean): readonly SttEvent[];
  isReady?(): boolean;
  onConnectionLost?(): void;
  attach?(host: SttProtocolHost): void;
  onFinalizeSent?(contextId: string): void;
}

export interface Transport {
  ensureReady(): Promise<void>;
  send(frame: SocketData): void;
  close(): Promise<void>;
  readonly isReady?: boolean;
  reset?(): void;
}

export interface PacketSink {
  push(route: Route, packet: unknown): void;
}
