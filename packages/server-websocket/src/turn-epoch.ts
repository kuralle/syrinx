import type { TurnEpochMap } from "@kuralle-syrinx/core";
import { requiredString } from "./json-message.js";

export interface TurnChangeMessage {
  readonly type: "turn_change";
  readonly turnId: string;
  readonly turnEpoch: number;
}

export function announceTurnEpoch(
  epochs: TurnEpochMap,
  contextId: string,
  send: (message: TurnChangeMessage) => boolean,
): boolean {
  if (epochs.has(contextId)) return true;
  return send({ type: "turn_change", turnId: contextId, turnEpoch: epochs.epochFor(contextId) });
}

export function parseTurnChange(value: Record<string, unknown>): TurnChangeMessage {
  const turnEpoch = value.turnEpoch;
  if (typeof turnEpoch !== "number") throw new Error("turn_change.turnEpoch must be a number");
  return { type: "turn_change", turnId: requiredString(value.turnId, "turn_change.turnId"), turnEpoch };
}

export function contextIdForEpoch(epochs: TurnEpochMap, turnEpoch: number): string | undefined {
  if (turnEpoch === 0) return undefined;
  const contextId = epochs.contextIdFor(turnEpoch);
  if (contextId === undefined) {
    throw new Error(`Websocket audio turnEpoch ${String(turnEpoch)} was never announced with turn_change`);
  }
  return contextId;
}
