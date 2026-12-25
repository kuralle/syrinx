import { readPositiveInteger } from "./config-values.js";
export interface RetryConfig {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 2000,
};

export const VOICE_PROVIDER_RETRY_CONFIG: RetryConfig = {
  maxAttempts: 6,
  baseDelayMs: 250,
  maxDelayMs: 10_000,
};

export const VOICE_PROVIDER_OUTAGE_RETRY_CONFIG: RetryConfig = {
  maxAttempts: 4,
  baseDelayMs: 4_000,
  maxDelayMs: 10_000,
};

export function readRetryConfig(config: Record<string, unknown>): RetryConfig {
  return readRetryConfigWithDefaults(config, DEFAULT_RETRY_CONFIG);
}

export function readProviderRetryConfig(config: Record<string, unknown>): RetryConfig {
  const profile = typeof config["retry_profile"] === "string" ? config["retry_profile"] : "";
  return readRetryConfigWithDefaults(
    config,
    profile === "provider_outage" ? VOICE_PROVIDER_OUTAGE_RETRY_CONFIG : VOICE_PROVIDER_RETRY_CONFIG,
  );
}

function readRetryConfigWithDefaults(config: Record<string, unknown>, defaults: RetryConfig): RetryConfig {
  return {
    maxAttempts: readPositiveInteger(config["retry_max_attempts"], defaults.maxAttempts),
    baseDelayMs: readPositiveInteger(config["retry_base_delay_ms"], defaults.baseDelayMs),
    maxDelayMs: readPositiveInteger(config["retry_max_delay_ms"], defaults.maxDelayMs),
  };
}

export function retryDelayMs(attemptIndex: number, config: RetryConfig): number {
  const exponential = config.baseDelayMs * 2 ** Math.max(0, attemptIndex - 1);
  return Math.min(config.maxDelayMs, exponential);
}

export function retryDelayWithJitterMs(
  attemptIndex: number,
  config: RetryConfig,
  rng: () => number = Math.random,
): number {
  const base = retryDelayMs(attemptIndex, config);
  const half = base / 2;
  return Math.round(half + rng() * half);
}

export async function waitForRetryDelay(attemptIndex: number, config: RetryConfig, signal?: AbortSignal): Promise<void> {
  const delayMs = retryDelayWithJitterMs(attemptIndex, config);
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const timeout = setTimeout(resolve, delayMs);
    const onAbort = (): void => {
      clearTimeout(timeout);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(): Error {
  const err = new Error("Retry aborted");
  err.name = "AbortError";
  return err;
}
