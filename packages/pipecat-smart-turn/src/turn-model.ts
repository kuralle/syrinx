import type { PluginConfig } from "@kuralle-syrinx/core";

export interface TurnModel {
  hear(samples: Int16Array): number | null;
  score(): number;
  close(): void;
}

export type OpenTurnModel = () => TurnModel;

export const SAMPLE_RATE = 16_000;
export const DEFAULT_THRESHOLD = 0.17;

export function assertSampleRate(config: PluginConfig): void {
  const sampleRate = readNonNegativeNumber(config["sample_rate"], SAMPLE_RATE);
  if (sampleRate !== SAMPLE_RATE) {
    throw new Error(`The turn model requires 16 kHz PCM input, got ${String(sampleRate)} Hz`);
  }
}

export function readNonNegativeNumber(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

export function readProbability(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

export function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}
