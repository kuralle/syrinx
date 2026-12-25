import { Agent } from "agents";
import { withVoice } from "@kuralle-syrinx/cf-agents";
import {
  createRealtimeReasoner,
  realtimeVoicePipeline,
  type RealtimeSessionEnv,
} from "./live-realtime-session.js";
import { LOCATION_HINT, healthResponse } from "./placement.js";

export interface Env extends RealtimeSessionEnv {
  readonly REALTIME_VOICE_CONVERSATIONS: DurableObjectNamespace;
}

const INPUT_SAMPLE_RATE_HZ = 16000;
const OUTPUT_SAMPLE_RATE_HZ = 16000;

export class RealtimeVoiceConversation extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  ...realtimeVoicePipeline,
  reasoner: (env, ctx) => createRealtimeReasoner(env, ctx),
  inputSampleRateHz: INPUT_SAMPLE_RATE_HZ,
  outputSampleRateHz: OUTPUT_SAMPLE_RATE_HZ,
  resumeWindowMs: 15_000,
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return healthResponse(request);
    if (url.pathname !== "/ws") return new Response("not found", { status: 404 });
    const sessionId = url.searchParams.get("sessionId") ?? crypto.randomUUID();
    const id = env.REALTIME_VOICE_CONVERSATIONS.idFromName(sessionId);
    return await env.REALTIME_VOICE_CONVERSATIONS.get(id, { locationHint: LOCATION_HINT }).fetch(request);
  },
};
