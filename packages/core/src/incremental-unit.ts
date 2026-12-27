export type IuState = "hypothesized" | "committed" | "revoked";

export interface IncrementalUnitId {
  readonly contextId: string;
  readonly iuId: string;
  readonly epoch: number;
}

export interface IncrementalUnit {
  readonly id: IncrementalUnitId;
  readonly kind: "user_turn" | "assistant_response" | "tts_segment";
  state: IuState;
  committedPrefix?: { chars?: number; ms?: number; cutShort?: boolean };
}