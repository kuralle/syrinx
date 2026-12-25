import { describe, expect, it } from "vitest";

import { costOf, DEFAULT_PRICE_CATALOG } from "./pricing.js";
import { usage } from "./test-helpers.js";

const UNPRICED = { usd: null, unpriced: true };

describe("costOf", () => {
  it.each([
    ["stt", "deepgram", "nova-3", { audioSeconds: 60 }, 0.0077],
    ["stt", "google", "latest_long", { audioSeconds: 60 }, 0.016],
    ["stt", "elevenlabs", "scribe_v2_realtime", { audioSeconds: 3600 }, 0.39],
    ["llm", "openai", "gpt-4.1-mini", { inputTokens: 1_000_000, outputTokens: 500_000 }, 0.4 + 0.8],
  ] as const)("prices %s %s/%s from its usage × catalog rate", (stage, provider, model, amounts, usd) => {
    const result = costOf(usage({ stage, provider, model, ...amounts }), DEFAULT_PRICE_CATALOG);
    expect(result.unpriced).toBeUndefined();
    expect(result.usd).toBeCloseTo(usd, 10);
  });

  it.each([
    ["cartesia", "sonic-3", 50],
    ["gemini", "gemini-2.5-flash-preview-tts", 0.5],
    ["elevenlabs", "eleven_flash_v2_5", 50],
  ])("prices a million characters of %s/%s TTS at exactly $%s", (provider, model, usd) => {
    const packet = usage({ stage: "tts", provider, model, characters: 1_000_000 });
    expect(costOf(packet, DEFAULT_PRICE_CATALOG)).toEqual({ usd });
  });

  it.each([
    ["an unknown provider/model", { stage: "stt", provider: "acme", model: "mystery", audioSeconds: 10 }],
    ["grok STT (no public list price)", { stage: "stt", provider: "grok", model: "stt", audioSeconds: 10 }],
    ["grok TTS (no public list price)", { stage: "tts", provider: "grok", model: "eve", characters: 1000 }],
    ["epsilon TTS (no public list price)", { stage: "tts", provider: "epsilon", model: "epsilon-tts", characters: 1000 }],
    ["a missing provider and model", { stage: "llm", inputTokens: 100, outputTokens: 10 }],
  ] as const)("returns unpriced (not 0) for %s", (_name, fields) => {
    expect(costOf(usage(fields), DEFAULT_PRICE_CATALOG)).toEqual(UNPRICED);
  });

  it.each([
    { stage: "stt", model: "whisper", audioSeconds: 100 },
    { stage: "tts", model: "tts", characters: 50_000 },
    { stage: "llm", model: "llm", inputTokens: 9_000, outputTokens: 1_000 },
  ] as const)("returns 0 for the declared-local $stage model", (fields) => {
    expect(costOf(usage({ provider: "local", ...fields }), DEFAULT_PRICE_CATALOG)).toEqual({ usd: 0 });
  });

  it("uses a custom catalog when provided", () => {
    const catalog = {
      source: "test",
      version: "0",
      stt: { "deepgram/nova-3": { usdPerAudioSecond: 1 } },
      llm: {},
      tts: {},
    };
    const packet = usage({ stage: "stt", provider: "deepgram", model: "nova-3", audioSeconds: 2.5 });
    expect(costOf(packet, catalog)).toEqual({ usd: 2.5 });
  });
});
