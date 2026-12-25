import { describe, expect, it } from "vitest";

import type { PriceCatalog } from "./pricing.js";
import { SpendCapGuard } from "./spend-cap.js";
import { usage } from "./test-helpers.js";

const catalog: PriceCatalog = {
  source: "test",
  version: "0",
  stt: { "deepgram/nova-3": { usdPerAudioSecond: 0.1 } },
  llm: {
    "openai/gpt-4.1-mini": {
      usdPer1MInputTokens: 1,
      usdPer1MOutputTokens: 1,
    },
  },
  tts: { "cartesia/sonic-3": { usdPer1MCharacters: 1_000_000 } },
};

const recognized = (audioSeconds: number, provider = "deepgram", model = "nova-3") =>
  usage({ stage: "stt", provider, model, audioSeconds });

describe("SpendCapGuard", () => {
  it("stays under the cap until a packet crosses it, then exceeds exactly once at the crossing", () => {
    const guard = new SpendCapGuard({ maxUsd: 1.0, catalog });

    guard.record(recognized(5));
    expect(guard.check()).toEqual({ exceeded: false, spentUsd: 0.5 });

    guard.record(recognized(4));
    expect(guard.check()).toEqual({ exceeded: false, spentUsd: 0.9 });

    guard.record(usage({ stage: "tts", provider: "cartesia", model: "sonic-3", characters: 0.2 }));
    expect(guard.check().exceeded).toBe(true);
    expect(guard.check().spentUsd).toBeCloseTo(1.1, 10);

    guard.record(recognized(1));
    expect(guard.check().exceeded).toBe(true);
    expect(guard.check().spentUsd).toBeCloseTo(1.2, 10);
  });

  it("does not count unpriced usage toward spend", () => {
    const guard = new SpendCapGuard({ maxUsd: 0.01, catalog });
    guard.record(recognized(100, "unknown", "x"));
    expect(guard.check()).toEqual({ exceeded: false, spentUsd: 0 });
  });

  it("check does not mutate state (observe/control separation)", () => {
    const guard = new SpendCapGuard({ maxUsd: 10, catalog });
    guard.record(recognized(2));
    const expected = { exceeded: false, spentUsd: 0.2 };
    expect([guard.check(), guard.check()]).toEqual([expected, expected]);
  });

  it.each([-1, Number.NaN])("rejects invalid maxUsd %s", (maxUsd) => {
    expect(() => new SpendCapGuard({ maxUsd, catalog })).toThrow(/maxUsd/);
  });
});
