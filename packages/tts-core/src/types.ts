import type { Route } from "@kuralle-syrinx/core";
import type { SocketData } from "@kuralle-syrinx/ws";

export type AttributionKey = string & { readonly __brand: "TtsAttributionKey" };

export function attributionKey(value: string): AttributionKey {
  return value as AttributionKey;
}

export type WireEvent =
  | { readonly type: "audio"; readonly key: AttributionKey; readonly pcm: Uint8Array }
  | { readonly type: "utterance_end"; readonly key: AttributionKey }
  | { readonly type: "context_end"; readonly key: AttributionKey }
  | { readonly type: "cancelled"; readonly key: AttributionKey }
  | {
      readonly type: "error";
      readonly key: AttributionKey | null;
      readonly error: Error;
      readonly endsContext?: boolean;
    }
  | {
      readonly type: "sideband";
      readonly key: AttributionKey;
      readonly route: Route;
      readonly build: (contextId: string, timestampMs: number) => unknown;
    }
  | { readonly type: "ignore" };

export interface WireProtocol {
  attributionFor(contextId: string): { readonly key: AttributionKey; readonly contextId: string };
  encodeText(key: AttributionKey, text: string): readonly SocketData[];
  encodeFinish(contextId: string, activeKeys: readonly AttributionKey[]): readonly SocketData[];
  encodeCancel(key: AttributionKey, contextId: string): readonly SocketData[];
  encodeClose(): readonly SocketData[];
  decode(data: SocketData, isBinary: boolean): readonly WireEvent[];
  connected?(): void;
  finishRequested?(key: AttributionKey): readonly WireEvent[];
  finishTimedOut?(key: AttributionKey): readonly WireEvent[];
}

export interface Transport {
  ensureReady(): Promise<void>;
  send(frame: SocketData): void;
  close(): Promise<void>;
}

export type TimerHandle = unknown;

export interface TimerPort {
  set(ms: number, fn: () => void): TimerHandle;
  clear(handle: TimerHandle): void;
}

export interface PacketSink {
  push(route: Route, packet: unknown): void;
}
