import { createOpenAI } from "@ai-sdk/openai";
import { createDurableRuntime, KuralleAgent } from "@kuralle-agents/cf-agent";
import { defineAgent, defineProcedure } from "@kuralle-agents/core";
import { withVoice } from "@kuralle-syrinx/cf-agents";
import { DeepgramFluxSTTPlugin, DeepgramTTSPlugin } from "@kuralle-syrinx/deepgram";
import { fromKuralleRuntime } from "@kuralle-syrinx/kuralle";
import { createWorkersSocket } from "@kuralle-syrinx/ws/workers";
import { routeAgentRequest } from "agents";
import { z } from "zod";

interface Env extends Record<string, unknown> {
  OPENAI_API_KEY: string;
  DEEPGRAM_API_KEY: string;
}

const visit = defineProcedure<{ day: string; name: string }>({
  id: "visit",
  description: "Book a clinic visit.",
  stateSchema: z.object({ day: z.string(), name: z.string() }),
  instructions: "Read the name and the day back and ask the person to confirm. Then say the exact reference.",
  actions: {
    book: {
      description: "Book the visit.",
      requiresConfirmation: true,
      effect: "non_idempotent_write",
      completesProcedure: true,
      execute: async ({ state }) => ({ reference: `VISIT-${state.day.toUpperCase()}` }),
    },
  },
});

class TextDesk extends KuralleAgent<Env> {
  protected override getAgents() {
    return [
      defineAgent({
        id: "desk",
        model: createOpenAI({ apiKey: this.env.OPENAI_API_KEY })("gpt-4.1-mini"),
        instructions: "You answer for a small clinic. Reply in one or two short sentences, with no lists or symbols.",
        procedures: [visit],
      }),
    ];
  }

  protected override getDefaultAgentId() {
    return "desk";
  }

  async voiceReasoner() {
    const sessionId = this.getDurableObjectId();
    const runtime = await createDurableRuntime(this.getSqlExecutor(), sessionId, {
      ...this.getRuntimeConfig(),
      agents: this.getAgents(),
      defaultAgentId: this.getDefaultAgentId(),
      defaultWorkingMemoryStore: this.getWorkingMemoryStore(),
    });
    return fromKuralleRuntime(runtime, { sessionId });
  }
}

export class ClinicDesk extends withVoice<Env, typeof TextDesk>(TextDesk, {
  isVoiceConnection: (request) => new URL(request.url).searchParams.has("voice"),
  endpointingOwner: "provider_stt",
  stt: (env) => ({
    plugin: new DeepgramFluxSTTPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY, sample_rate: 16000 },
  }),
  tts: (env) => ({
    plugin: new DeepgramTTSPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY, sample_rate: 16000 },
  }),
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
};
