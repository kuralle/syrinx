import type { PacketKindMap, VoicePacket } from "./packets.js";
import { MEDIA_KINDS, Route, type PipelineBus } from "./pipeline-bus.js";

type FieldsOf<P> = P extends unknown ? Partial<Omit<P, "kind" | "contextId" | "timestampMs">> : never;
type PacketOf<K extends string> = K extends keyof PacketKindMap ? PacketKindMap[K] : VoicePacket;

function defaultRoute(kind: string): Route {
  if (MEDIA_KINDS.has(kind)) return Route.Media;
  return kind.startsWith("interrupt.") || kind.endsWith(".error") ? Route.Critical : Route.Main;
}

export function pushPacket<K extends keyof PacketKindMap>(
  bus: PipelineBus,
  kind: K,
  contextId: string,
  fields: FieldsOf<PacketKindMap[K]> = {} as FieldsOf<PacketKindMap[K]>,
  timestampMs = Date.now(),
): void {
  bus.push(defaultRoute(kind), { ...fields, kind, contextId, timestampMs } as unknown as PacketKindMap[K]);
}

export function collectPackets<K extends string>(bus: PipelineBus, kind: K): PacketOf<K>[] {
  const packets: PacketOf<K>[] = [];
  bus.on(kind, (packet) => {
    packets.push(packet as PacketOf<K>);
  });
  return packets;
}

export { ToneListener, ToneStt, ToneTts, speakTones } from "./tone-speech.js";
