import type { CallTransferPacket } from "./packets.js";

export type CarrierAnswer = "accepted" | "refused";

export interface CallControl {
  readonly whenHeard?: () => Promise<void>;
  readonly hangUp?: () => Promise<CarrierAnswer>;
  readonly transfer?: (packet: CallTransferPacket) => Promise<CarrierAnswer>;
  readonly rescue?: () => Promise<CarrierAnswer>;
}
