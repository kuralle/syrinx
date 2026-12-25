import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from "@kuralle-syrinx/deepgram";
import { PipecatEOSPlugin } from "@kuralle-syrinx/pipecat-smart-turn/eos";
import {
  createLiveReasoner,
  createWorkersAiSmartTurnPredictor,
  hasLiveSessionCredentials,
  liveCascadedPipeline,
  type LiveSessionEnv,
} from "./live-session.js";

const VECTORIZE = {} as import("@cloudflare/workers-types").VectorizeIndex;
const ctx = { sessionId: "s1" };
const env: LiveSessionEnv = { DEEPGRAM_API_KEY: "dg-key", OPENAI_API_KEY: "oa-key", VECTORIZE };

function resolveOwner(env: LiveSessionEnv): "provider_stt" | "smart_turn" {
  const owner = liveCascadedPipeline.endpointingOwner;
  return typeof owner === "function" ? owner(env) : (owner ?? "provider_stt");
}

describe("liveCascadedPipeline", () => {
  it("is a cascaded pipeline with a tightened force-finalize timeout", () => {
    expect(liveCascadedPipeline.stt).toBeDefined();
    expect(liveCascadedPipeline.tts).toBeDefined();
    expect(liveCascadedPipeline.sttForceFinalizeTimeoutMs).toBe(3500);
  });

  it("defaults to provider_stt with no eos when env.AI is absent", () => {
    expect(resolveOwner(env)).toBe("provider_stt");
    expect(liveCascadedPipeline.eos?.(env, ctx)).toBeUndefined();
    expect(createWorkersAiSmartTurnPredictor(env)).toBeUndefined();
  });

  it("selects smart_turn + PipecatEOSPlugin when env.AI is present", () => {
    const withAi: LiveSessionEnv = { ...env, AI: { run: async () => ({ is_complete: true, probability: 0.9 }) } };
    expect(resolveOwner(withAi)).toBe("smart_turn");
    expect(createWorkersAiSmartTurnPredictor(withAi)).toBeTruthy();
    expect(liveCascadedPipeline.eos?.(withAi, ctx)?.plugin).toBeInstanceOf(PipecatEOSPlugin);
  });

  it("builds Deepgram Nova-3 STT (VAD events) and Aura TTS stages from the env", () => {
    const stt = liveCascadedPipeline.stt!(env, ctx);
    expect(stt.plugin).toBeInstanceOf(DeepgramSTTPlugin);
    expect(stt.config).toMatchObject({
      model: "nova-3",
      endpointing: 500,
      vad_events: true,
      utterance_end_ms: 1000,
      api_key: "dg-key",
    });

    const tts = liveCascadedPipeline.tts!(env, ctx);
    expect(tts.plugin).toBeInstanceOf(DeepgramTTSPlugin);
    expect(tts.config).toMatchObject({ model: "aura-2-thalia-en", api_key: "dg-key" });
  });

  it("requires DEEPGRAM_API_KEY to build the stt/tts stages", () => {
    const keyless = { OPENAI_API_KEY: "k", VECTORIZE };
    expect(() => liveCascadedPipeline.stt!(keyless, ctx)).toThrow(/DEEPGRAM_API_KEY/);
    expect(() => liveCascadedPipeline.tts!(keyless, ctx)).toThrow(/DEEPGRAM_API_KEY/);
  });
});

describe("createLiveReasoner", () => {
  it("requires OPENAI_API_KEY and VECTORIZE", async () => {
    await expect(createLiveReasoner({ VECTORIZE }, ctx)).rejects.toThrow(/OPENAI_API_KEY/);
    const unindexed = { OPENAI_API_KEY: "k", VECTORIZE: undefined as unknown as typeof VECTORIZE };
    await expect(createLiveReasoner(unindexed, ctx)).rejects.toThrow(/VECTORIZE/);
  });

  it("reports credential presence via hasLiveSessionCredentials", () => {
    expect(hasLiveSessionCredentials(env)).toBe(true);
    expect(hasLiveSessionCredentials({ OPENAI_API_KEY: "o", VECTORIZE })).toBe(false);
  });
});

describe("worker edge safety", () => {
  it.each([
    "live-session.ts",
    "worker.ts",
    "live-realtime-session.ts",
    "worker-realtime.ts",
    "kuralle-realtime-agent.ts",
  ])("%s stays free of Node-only primitives and node: imports", (file) => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const [index, line] of source.split("\n").entries()) {
      expect(line, `${file}:${index + 1}`).not.toMatch(/\bBuffer\b|from "node:|process\./);
    }
  });
});
