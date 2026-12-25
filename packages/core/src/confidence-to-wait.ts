export interface ConfidenceToWaitConfig {
  readonly minWaitMs?: number;
  readonly maxWaitMs?: number;
}

const DEFAULT_MIN_WAIT_MS = 150;
const DEFAULT_MAX_WAIT_MS = 2000;

export function confidenceToWaitMs(
  confidence: number,
  config: ConfidenceToWaitConfig = {},
): number {
  const minWaitMs = config.minWaitMs ?? DEFAULT_MIN_WAIT_MS;
  const maxWaitMs = config.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  if (maxWaitMs < minWaitMs) {
    throw new Error(`maxWaitMs (${String(maxWaitMs)}) must be >= minWaitMs (${String(minWaitMs)})`);
  }

  const clamped = Math.min(1, Math.max(0, confidence));
  const span = maxWaitMs - minWaitMs;
  return Math.round(maxWaitMs - clamped * span);
}