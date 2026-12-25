import type { PluginConfig } from "@kuralle-syrinx/core";

export interface SmartTurnPredictor {
  initialize(config: PluginConfig): Promise<void>;
  predict(audio: Float32Array): Promise<number>;
  close(): Promise<void>;
}

export function readNonNegativeNumber(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}
