import { Agent } from "agents";
import type { VoicePlugin } from "@kuralle-syrinx/core";
import { fromGeminiLive } from "@kuralle-syrinx/realtime";
import { withVoice } from "./with-voice.js";

interface Env extends Record<string, unknown> {
  GEMINI_API_KEY: string;
}

export class RealtimeVoiceAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  realtime: (env) => fromGeminiLive({ apiKey: env.GEMINI_API_KEY }),
  delegateToolName: "consult_knowledge",
}) {}

const noopPlugin: VoicePlugin = { initialize: async () => {}, close: async () => {} };

export class CascadedVoiceAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  stt: () => ({ plugin: noopPlugin, config: { model: "nova-3" } }),
  tts: () => ({ plugin: noopPlugin, config: { voice_id: "v" } }),
  reasoner: () => ({
    stream: async function* () {
      return;
    },
  }),
}) {}
