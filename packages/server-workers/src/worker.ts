import { Agent } from "agents";
import { withVoice } from "@kuralle-syrinx/cf-agents";
import type { CallCounter } from "@kuralle-syrinx/cf-agents/call-counter";
import { R2EdgeRecorder } from "@kuralle-syrinx/cf-agents/r2-recorder";
import {
  createLiveReasoner,
  liveCascadedPipeline,
  type LiveSessionEnv,
} from "./live-session.js";
import { LOCATION_HINT, healthResponse } from "./placement.js";

export { CallCounter } from "@kuralle-syrinx/cf-agents/call-counter";

export interface Env extends LiveSessionEnv {
  CALL_COUNTER: DurableObjectNamespace<CallCounter>;
  MAX_CONCURRENT_CALLS?: string;
  VOICE_CONVERSATIONS: DurableObjectNamespace;
  TWILIO_VOICE_CONVERSATIONS: DurableObjectNamespace;
  TELNYX_VOICE_CONVERSATIONS: DurableObjectNamespace;
  RECORDINGS?: R2Bucket;
}

const TWILIO_STREAM_PATH = "/twilio/";
const ALL_LINES_BUSY_TWIML =
  '<?xml version="1.0" encoding="UTF-8"?>\n<Response><Say>All lines are busy. Please call again in a few minutes.</Say></Response>';
const INPUT_SAMPLE_RATE_HZ = 16000;
const OUTPUT_SAMPLE_RATE_HZ = 16000;

function callLimit(env: Env) {
  const maxCalls = Number(env.MAX_CONCURRENT_CALLS);
  return maxCalls > 0 ? { counter: env.CALL_COUNTER.getByName("all"), maxCalls } : undefined;
}

export class VoiceConversation extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  ...liveCascadedPipeline,
  callLimit,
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
  callLimit,
  sessionId: (request) => twilioSessionId(new URL(request.url)),
  reasoner: (env, ctx) => createLiveReasoner(env, ctx),
  inputSampleRateHz: INPUT_SAMPLE_RATE_HZ,
  resumeWindowMs: 15_000,
}) {}

export class TelnyxVoiceConversation extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  transport: "telnyx",
  ...liveCascadedPipeline,
  callLimit,
  reasoner: (env, ctx) => createLiveReasoner(env, ctx),
  inputSampleRateHz: INPUT_SAMPLE_RATE_HZ,
  resumeWindowMs: 15_000,
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return healthResponse(request);
    if (url.pathname === "/recordings") return await listRecordings(url, env);
    if (url.pathname === "/incoming-call") return await twilioIncomingCallResponse(request, url, env);
    if (url.pathname === "/telnyx-stream-start") return await telnyxStreamStartResponse(request, url);
    if (url.pathname.startsWith(TWILIO_STREAM_PATH)) {
      const id = env.TWILIO_VOICE_CONVERSATIONS.idFromName(twilioSessionId(url));
      return await env.TWILIO_VOICE_CONVERSATIONS.get(id, { locationHint: LOCATION_HINT }).fetch(request);
    }
    const sessionId = url.searchParams.get("sessionId") ?? crypto.randomUUID();
    if (url.pathname === "/telnyx") {
      const id = env.TELNYX_VOICE_CONVERSATIONS.idFromName(sessionId);
      return await env.TELNYX_VOICE_CONVERSATIONS.get(id, { locationHint: LOCATION_HINT }).fetch(request);
    }
    if (url.pathname !== "/ws") return new Response("not found", { status: 404 });
    const id = env.VOICE_CONVERSATIONS.idFromName(sessionId);
    return await env.VOICE_CONVERSATIONS.get(id, { locationHint: LOCATION_HINT }).fetch(request);
  },
};

function twilioSessionId(url: URL): string {
  return decodeURIComponent(url.pathname.slice(TWILIO_STREAM_PATH.length));
}

async function twilioIncomingCallResponse(request: Request, url: URL, env: Env): Promise<Response> {
  let callSid = url.searchParams.get("CallSid") ?? "";
  if (!callSid && request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const value = form?.get("CallSid");
    if (typeof value === "string") callSid = value;
  }
  const limit = callLimit(env);
  if (limit && (await limit.counter.activeCalls()) >= limit.maxCalls) return xmlResponse(ALL_LINES_BUSY_TWIML);
  const sessionId = callSid || crypto.randomUUID();
  const wsScheme = url.protocol === "https:" ? "wss" : "ws";
  const streamUrl = `${wsScheme}://${url.host}${TWILIO_STREAM_PATH}${encodeURIComponent(sessionId)}`;
  const twiml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    "  <Connect>",
    `    <Stream url="${xmlEscape(streamUrl)}" />`,
    "  </Connect>",
    "</Response>",
  ].join("\n");
  return xmlResponse(twiml);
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
  return xmlResponse(texml);
}

function xmlResponse(xml: string): Response {
  return new Response(xml, { headers: { "content-type": "text/xml; charset=utf-8" } });
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

async function listRecordings(url: URL, env: Env): Promise<Response> {
  const sessionId = url.searchParams.get("sessionId");
  if (!env.RECORDINGS || !sessionId) return new Response("not found", { status: 404 });
  const listed = await env.RECORDINGS.list({ prefix: `recordings/${sessionId}/` });
  return Response.json(listed.objects.map((o) => ({ key: o.key, size: o.size })));
}
