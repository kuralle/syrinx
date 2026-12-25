import type { Reasoner } from "@kuralle-syrinx/core";
import type { VoicePipelineFields, VoicePipelineContext } from "@kuralle-syrinx/cf-agents";
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from "@kuralle-syrinx/deepgram";
import { PipecatEOSPlugin } from "@kuralle-syrinx/pipecat-smart-turn/eos";
import { createWorkersSocket } from "@kuralle-syrinx/ws/workers";
import type { VectorizeIndex } from "@cloudflare/workers-types";
import { createRealtimeKuralleReasoner } from "./kuralle-realtime-agent.js";
import { WorkersAiSmartTurnPredictor, type Ai } from "./workers-ai-smart-turn.js";

export interface LiveSessionEnv {
  readonly DEEPGRAM_API_KEY?: string;
  readonly OPENAI_API_KEY?: string;
  readonly OPENAI_MODEL?: string;
  readonly VECTORIZE: VectorizeIndex;
  readonly AI?: Ai;
}

const DEFAULT_DEEPGRAM_TTS_MODEL = "aura-2-thalia-en";
const INPUT_SAMPLE_RATE_HZ = 16000;
const OUTPUT_SAMPLE_RATE_HZ = 16000;

export function hasLiveSessionCredentials(env: LiveSessionEnv): boolean {
  return Boolean(env.DEEPGRAM_API_KEY?.trim() && env.OPENAI_API_KEY?.trim() && env.VECTORIZE);
}

export const liveCascadedPipeline: VoicePipelineFields<LiveSessionEnv> = {
  stt: (env) => ({
    plugin: new DeepgramSTTPlugin(createWorkersSocket),
    config: {
      api_key: requireKey(env.DEEPGRAM_API_KEY, "DEEPGRAM_API_KEY"),
      sample_rate: INPUT_SAMPLE_RATE_HZ,
      model: "nova-3",
      language: "en-US",
      endpointing: 500,
      utterance_end_ms: 1000,
      provider_finalize_timeout_ms: 2500,
      finalize_timeout_fallback: true,
      vad_events: true,
    },
  }),
  tts: (env) => ({
    plugin: new DeepgramTTSPlugin(createWorkersSocket),
    config: {
      api_key: requireKey(env.DEEPGRAM_API_KEY, "DEEPGRAM_API_KEY"),
      model: DEFAULT_DEEPGRAM_TTS_MODEL,
      sample_rate: OUTPUT_SAMPLE_RATE_HZ,
    },
  }),
  eos: (env) => {
    const predictor = createWorkersAiSmartTurnPredictor(env);
    return predictor ? { plugin: new PipecatEOSPlugin(predictor), config: {} } : undefined;
  },
  endpointingOwner: (env) => (env.AI ? "smart_turn" : "provider_stt"),
  sttForceFinalizeTimeoutMs: 3500,
};

export async function createLiveReasoner(env: LiveSessionEnv, ctx: VoicePipelineContext): Promise<Reasoner> {
  requireKey(env.OPENAI_API_KEY, "OPENAI_API_KEY");
  if (!env.VECTORIZE) throw new Error("VECTORIZE binding is required to start a live voice session");
  return createRealtimeKuralleReasoner(env, { sessionId: ctx.sessionId });
}

export function createWorkersAiSmartTurnPredictor(env: LiveSessionEnv): WorkersAiSmartTurnPredictor | undefined {
  if (!env.AI) return undefined;
  return new WorkersAiSmartTurnPredictor(env.AI);
}

function requireKey(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`${name} is required to start a live voice session`);
  return trimmed;
}
