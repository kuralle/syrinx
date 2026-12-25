import { Agent } from "agents";
import { withVoice } from "@kuralle-syrinx/cf-agents";
import { R2EdgeRecorder } from "@kuralle-syrinx/cf-agents/r2-recorder";
import {
  createLiveReasoner,
  liveCascadedPipeline,
  type LiveSessionEnv,
} from "./live-session.js";
import { LOCATION_HINT, healthResponse } from "./placement.js";

export interface Env extends LiveSessionEnv {
  VOICE_CONVERSATIONS: DurableObjectNamespace;
  TWILIO_VOICE_CONVERSATIONS: DurableObjectNamespace;
  TELNYX_VOICE_CONVERSATIONS: DurableObjectNamespace;
  RECORDINGS?: R2Bucket;
  AI?: import("./workers-ai-smart-turn.js").Ai;
}

const INPUT_SAMPLE_RATE_HZ = 16000;
const OUTPUT_SAMPLE_RATE_HZ = 16000;

export class VoiceConversation extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  ...liveCascadedPipeline,
  reasoner: (env, ctx) => createLiveReasoner(env, ctx),
  recorder: (env, { sessionId }) =>
    env.RECORDINGS
      ? new R2EdgeRecorder({ bucket: env.RECORDINGS, sessionId, startedAtMs: Date.now() })
      : undefined,
  inputSampleRateHz: INPUT_SAMPLE_RATE_HZ,
  outputSampleRateHz: OUTPUT_SAMPLE_RATE_HZ,
  resumeWindowMs: 15_000,
  idleTimeout: { durationMs: 0 },
}) {}

export class TwilioVoiceConversation extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  transport: "twilio",
  ...liveCascadedPipeline,
  reasoner: (env, ctx) => createLiveReasoner(env, ctx),
  inputSampleRateHz: INPUT_SAMPLE_RATE_HZ,
  resumeWindowMs: 15_000,
}) {}

export class TelnyxVoiceConversation extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  transport: "telnyx",
  ...liveCascadedPipeline,
  reasoner: (env, ctx) => createLiveReasoner(env, ctx),
  inputSampleRateHz: INPUT_SAMPLE_RATE_HZ,
  resumeWindowMs: 15_000,
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return healthResponse(request);
    if (url.pathname === "/recordings") return await listRecordings(url, env);
    if (url.pathname === "/incoming-call") return await twilioIncomingCallResponse(request, url);
    if (url.pathname === "/telnyx-stream-start") return await telnyxStreamStartResponse(request, url);
    const sessionId = url.searchParams.get("sessionId") ?? crypto.randomUUID();
    if (url.pathname === "/twilio") {
      const id = env.TWILIO_VOICE_CONVERSATIONS.idFromName(sessionId);
      return await env.TWILIO_VOICE_CONVERSATIONS.get(id, { locationHint: LOCATION_HINT }).fetch(request);
    }
    if (url.pathname === "/telnyx") {
      const id = env.TELNYX_VOICE_CONVERSATIONS.idFromName(sessionId);
      return await env.TELNYX_VOICE_CONVERSATIONS.get(id, { locationHint: LOCATION_HINT }).fetch(request);
    }
    if (url.pathname !== "/ws") return new Response("not found", { status: 404 });
    const id = env.VOICE_CONVERSATIONS.idFromName(sessionId);
    return await env.VOICE_CONVERSATIONS.get(id, { locationHint: LOCATION_HINT }).fetch(request);
  },
};

async function twilioIncomingCallResponse(request: Request, url: URL): Promise<Response> {
  let callSid = url.searchParams.get("CallSid") ?? "";
  if (!callSid && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const value = form?.get("CallSid");
    if (typeof value === "string") callSid = value;
  }
  const sessionId = callSid || crypto.randomUUID();
  const wsScheme = url.protocol === "https:" ? "wss" : "ws";
  const streamUrl = `${wsScheme}://${url.host}/twilio?sessionId=${encodeURIComponent(sessionId)}`;
  const twiml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    "  <Connect>",
    `    <Stream url="${xmlEscape(streamUrl)}" />`,
    "  </Connect>",
    "</Response>",
  ].join("\n");
  return new Response(twiml, { headers: { "content-type": "text/xml; charset=utf-8" } });
}

async function telnyxStreamStartResponse(request: Request, url: URL): Promise<Response> {
  let sessionId = url.searchParams.get("sessionId")?.trim() ?? "";
  if (!sessionId && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const value = form?.get("sessionId") ?? form?.get("CallControlId") ?? form?.get("call_control_id");
    if (typeof value === "string") sessionId = value.trim();
  }
  if (!sessionId) sessionId = crypto.randomUUID();

  const codec = (url.searchParams.get("codec")?.trim().toUpperCase() || "PCMU");
  const defaultRate = codec === "L16" || codec === "G722" ? "16000" : "8000";
  const sampleRate = url.searchParams.get("sampleRate")?.trim() || defaultRate;
  const format = url.searchParams.get("format")?.trim().toLowerCase() || "texml";

  const wsScheme = url.protocol === "https:" ? "wss" : "ws";
  const streamUrl = `${wsScheme}://${url.host}/telnyx?sessionId=${encodeURIComponent(sessionId)}`;

  if (format === "streaming_start") {
    return Response.json({
      stream_url: streamUrl,
      stream_track: "inbound_track",
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: codec,
      stream_bidirectional_sampling_rate: Number(sampleRate),
      send_silence_when_idle: true,
    });
  }

  const texml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Stream url="${xmlEscape(streamUrl)}" bidirectionalMode="rtp" bidirectionalCodec="${xmlEscape(codec)}" bidirectionalSamplingRate="${xmlEscape(sampleRate)}" />`,
    "</Response>",
  ].join("\n");
  return new Response(texml, { headers: { "content-type": "text/xml; charset=utf-8" } });
}

function xmlEscape(value: string): string {
  return value.replace(/[<>&"']/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] ?? c,
  );
}

async function listRecordings(url: URL, env: Env): Promise<Response> {
  const sessionId = url.searchParams.get("sessionId");
  if (!env.RECORDINGS || !sessionId) return new Response("not found", { status: 404 });
  const listed = await env.RECORDINGS.list({ prefix: `recordings/${sessionId}/` });
  return Response.json(listed.objects.map((o) => ({ key: o.key, size: o.size })));
}
