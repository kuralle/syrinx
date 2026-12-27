import type { Reasoner } from "@kuralle-syrinx/core";
import type { VoicePipelineFields, VoicePipelineContext } from "@kuralle-syrinx/cf-agents";
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from "@kuralle-syrinx/deepgram";
import { PipecatEOSPlugin } from "@kuralle-syrinx/pipecat-smart-turn";
import { SileroVADPlugin } from "@kuralle-syrinx/silero-vad";
import { createWorkersSocket } from "@kuralle-syrinx/ws/workers";
import type { VectorizeIndex } from "@cloudflare/workers-types";
import { createRealtimeKuralleReasoner } from "./kuralle-realtime-agent.js";

export interface LiveSessionEnv {
  readonly DEEPGRAM_API_KEY?: string;
  readonly OPENAI_API_KEY?: string;
  readonly OPENAI_MODEL?: string;
  readonly VECTORIZE: VectorizeIndex;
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
      emit_eos_on_final: false,
      finalize_on_speech_final: false,
      provider_finalize_timeout_ms: 2500,
      finalize_timeout_fallback: true,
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
  vad: () => ({ plugin: new SileroVADPlugin() }),
  eos: () => ({ plugin: new PipecatEOSPlugin() }),
  endpointingOwner: "smart_turn",
  sttForceFinalizeTimeoutMs: 3500,
};

export async function createLiveReasoner(env: LiveSessionEnv, ctx: VoicePipelineContext): Promise<Reasoner> {
  requireKey(env.OPENAI_API_KEY, "OPENAI_API_KEY");
  if (!env.VECTORIZE) throw new Error("VECTORIZE binding is required to start a live voice session");
  return createRealtimeKuralleReasoner(env, { sessionId: ctx.sessionId });
}

function requireKey(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`${name} is required to start a live voice session`);
  return trimmed;
}
