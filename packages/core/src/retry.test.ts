import { describe, expect, it } from "vitest";

import {
  DEFAULT_RETRY_CONFIG,
  VOICE_PROVIDER_OUTAGE_RETRY_CONFIG,
  VOICE_PROVIDER_RETRY_CONFIG,
  readProviderRetryConfig,
  readRetryConfig,
  retryDelayMs,
  retryDelayWithJitterMs,
  waitForRetryDelay,
} from "./retry.js";

describe("retry helpers", () => {
  it("reads bounded retry config from plugin config, defaulting to the default profile", () => {
    expect(
      readRetryConfig({ retry_max_attempts: 5, retry_base_delay_ms: 100, retry_max_delay_ms: 900 }),
    ).toEqual({ maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 900 });
    expect(readRetryConfig({})).toEqual(DEFAULT_RETRY_CONFIG);
  });

  it("backs off exponentially up to the configured cap", () => {
    const config = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 250 };
    expect([1, 2, 3].map((attempt) => retryDelayMs(attempt, config))).toEqual([100, 200, 250]);
  });

  it("applies equal jitter: half the deterministic delay plus a random half", () => {
    const config = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000 };
    expect([0, 1, 0.5].map((random) => retryDelayWithJitterMs(2, config, () => random))).toEqual([100, 200, 150]);
  });

  it("can be aborted while waiting", async () => {
    const controller = new AbortController();
    const wait = waitForRetryDelay(1, { maxAttempts: 3, baseDelayMs: 60_000, maxDelayMs: 60_000 }, controller.signal);

    controller.abort();
    await expect(wait).rejects.toMatchObject({ name: "AbortError" });
  });

  it("voice-provider profile keeps fast first reconnect but raises the backoff cap", () => {
    expect(retryDelayMs(1, VOICE_PROVIDER_RETRY_CONFIG)).toBe(250);
    expect(DEFAULT_RETRY_CONFIG.baseDelayMs).toBe(250);
    expect(retryDelayMs(10, VOICE_PROVIDER_RETRY_CONFIG)).toBe(10_000);
    expect(VOICE_PROVIDER_RETRY_CONFIG.maxAttempts).toBeGreaterThan(DEFAULT_RETRY_CONFIG.maxAttempts);
  });

  it("readProviderRetryConfig defaults to the voice-provider profile but honors overrides", () => {
    expect(readProviderRetryConfig({})).toEqual(VOICE_PROVIDER_RETRY_CONFIG);
    expect(readProviderRetryConfig({ retry_max_delay_ms: 3000 }).maxDelayMs).toBe(3000);
  });

  it("offers a provider-outage profile with a 4s floor and 10s cap", () => {
    const delays = [1, 2, 3].map((attempt) => retryDelayMs(attempt, VOICE_PROVIDER_OUTAGE_RETRY_CONFIG));
    expect(delays).toEqual([4_000, 8_000, 10_000]);
    expect(readProviderRetryConfig({ retry_profile: "provider_outage" })).toEqual(VOICE_PROVIDER_OUTAGE_RETRY_CONFIG);
    expect(readProviderRetryConfig({ retry_profile: "provider_outage", retry_base_delay_ms: 5000 }).baseDelayMs).toBe(5000);
  });
});
