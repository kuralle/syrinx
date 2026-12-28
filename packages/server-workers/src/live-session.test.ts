import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from "@kuralle-syrinx/deepgram";
import {
  createLiveReasoner,
  hasLiveSessionCredentials,
  liveCascadedPipeline,
  type LiveSessionEnv,
} from "./live-session.js";

const VECTORIZE = {} as import("@cloudflare/workers-types").VectorizeIndex;
const ctx = { sessionId: "s1", request: new Request("https://voice.example/call") };
const env: LiveSessionEnv = { DEEPGRAM_API_KEY: "dg-key", OPENAI_API_KEY: "oa-key", VECTORIZE };

describe("liveCascadedPipeline", () => {
  it("is a cascaded pipeline with a tightened force-finalize timeout", () => {
    expect(liveCascadedPipeline.stt).toBeDefined();
    expect(liveCascadedPipeline.tts).toBeDefined();
    expect(liveCascadedPipeline.sttForceFinalizeTimeoutMs).toBe(3500);
  });

  it("ends turns with the turn model inside the Worker, not with Deepgram", () => {
    expect(liveCascadedPipeline.endpointingOwner).toBe("smart_turn");
    expect(liveCascadedPipeline.vad?.(env, ctx)).toBeDefined();
    expect(liveCascadedPipeline.eos?.(env, ctx)).toBeDefined();
    expect(liveCascadedPipeline.stt!(env, ctx).config).toMatchObject({
      emit_eos_on_final: false,
      finalize_on_speech_final: false,
    });
  });

  it("builds Deepgram Nova-3 STT and Aura TTS stages from the env", () => {
    const stt = liveCascadedPipeline.stt!(env, ctx);
    expect(stt.plugin).toBeInstanceOf(DeepgramSTTPlugin);
    expect(stt.config).toMatchObject({
      model: "nova-3",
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
