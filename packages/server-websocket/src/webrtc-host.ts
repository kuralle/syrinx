import {
  TurnEpochMap,
  type VoiceAgentSession,
  type VoiceAgentSessionEvents,
} from "@kuralle-syrinx/core";
import { closeStreamingResamplers, type StreamingPcm16Resampler } from "@kuralle-syrinx/core/audio";
import { applyControlMessage, parseClientMessage } from "./client-message.js";
import { resampleAudioBytes } from "./inbound-audio.js";
import { announceTurnEpoch } from "./turn-epoch.js";
import { TurnMetricsTracker } from "./turn-metrics.js";
import { onUserTurnEnd } from "./user-turn-end.js";

const DEFAULT_SAMPLE_RATE_HZ = 16_000;
const CLOUDFLARE_REALTIME_BASE_URL = "https://rtc.live.cloudflare.com/v1";

export interface WebRtcPeerBridge {
  sendControlJson(payload: string): void;
  sendAudioPcm16(pcm16: Uint8Array, sampleRateHz: number, contextId: string): void;
  clearAudio?(contextId: string): void;
  close(code?: number, reason?: string): void;
}

export interface WebRtcHostOptions {
  readonly sessionId?: string;
  readonly contextId?: () => string;
  readonly inputSampleRateHz?: number;
  readonly outputSampleRateHz?: number;
}

export interface WebRtcSessionHandle {
  readonly sessionId: string;
  onUserAudio(pcm16: Uint8Array, sampleRateHz: number): void;
  onControlMessage(raw: string): void;
  close(code?: number, reason?: string): void;
}

export function attachWebRtcSession(
  session: VoiceAgentSession,
  peer: WebRtcPeerBridge,
  opts: WebRtcHostOptions = {},
): WebRtcSessionHandle {
  return new WebRtcSessionHost(session, peer, opts);
}

export class WebRtcSessionHost implements WebRtcSessionHandle {
  readonly sessionId: string;
  private readonly newContextId: () => string;
  private readonly inputSampleRateHz: number;
  private readonly outputSampleRateHz: number;
  private readonly turnEpochs = new TurnEpochMap("server");
  private readonly inboundResamplers = new Map<string, StreamingPcm16Resampler>();
  private readonly outboundResamplers = new Map<string, StreamingPcm16Resampler>();
  private readonly interruptedContextIds = new Set<string>();
  private readonly disposers: Array<() => void> = [];
  private currentContextId: string;
  private closed = false;

  constructor(
    private readonly session: VoiceAgentSession,
    private readonly peer: WebRtcPeerBridge,
    opts: WebRtcHostOptions = {},
  ) {
    this.sessionId = opts.sessionId ?? `session-${crypto.randomUUID()}`;
    this.newContextId = opts.contextId ?? (() => `turn-${crypto.randomUUID()}`);
    this.inputSampleRateHz = opts.inputSampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
    this.outputSampleRateHz = opts.outputSampleRateHz ?? DEFAULT_SAMPLE_RATE_HZ;
    this.currentContextId = this.newContextId();
    this.wireTurns();
    this.wireTranscripts();
    this.wireAssistantAudio();
    new TurnMetricsTracker(session, (message) => this.send(message), new Map(), { finalizeOnTtsEnd: true }).wire(
      this.disposers,
    );
    this.send({
      type: "ready",
      sessionId: this.sessionId,
      turnId: this.currentContextId,
      turnEpoch: this.turnEpochs.epochFor(this.currentContextId),
      resumed: false,
      audio: {
        inputSampleRateHz: this.inputSampleRateHz,
        outputSampleRateHz: this.outputSampleRateHz,
        encoding: "pcm_s16le",
        supportedInputCodecs: ["pcm_s16le"],
        channels: 1,
      },
    });
  }

  onUserAudio(pcm16: Uint8Array, sampleRateHz: number): void {
    if (this.closed) return;
    const audio = resampleAudioBytes(pcm16, sampleRateHz, this.inputSampleRateHz, this.inboundResamplers);
    if (audio.byteLength === 0) return;
    this.session.media.pushInbound(
      audio,
      this.inputSampleRateHz,
      this.currentContextId,
      Date.now(),
      "pcm_s16le",
      this.turnEpochs.epochFor(this.currentContextId),
    );
  }

  onControlMessage(raw: string): void {
    if (this.closed) return;
    try {
      const message = parseClientMessage(JSON.parse(raw));
      if (message.type === "codec_capability") return;
      if (message.type === "audio") throw new Error("WebRTC audio travels on the media track, not the control channel");
      this.currentContextId = applyControlMessage(
        this.session,
        message,
        this.currentContextId,
        this.newContextId,
        this.turnEpochs,
      );
    } catch (err) {
      this.send({
        type: "error",
        component: "transport",
        category: "invalid_input",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
    closeStreamingResamplers(this.inboundResamplers);
    closeStreamingResamplers(this.outboundResamplers);
    this.peer.close(code, reason);
  }

  private wireTurns(): void {
    this.disposers.push(
      this.session.bus.on("turn.change", ({ contextId }) => {
        this.currentContextId = contextId;
        this.announce(contextId);
      }),
      onUserTurnEnd(this.session.bus, ({ contextId, text }) => {
        this.interruptedContextIds.delete(contextId);
        this.send({
          type: "turn_complete",
          turnId: contextId,
          transcript: this.committedText(contextId, "user") ?? text,
        });
      }),
    );
  }

  private wireTranscripts(): void {
    this.on("user_started_speaking", ({ turnId }) => this.send({ type: "speech_started", turnId }));
    this.on("user_stopped_speaking", ({ turnId }) => this.send({ type: "speech_ended", turnId }));
    this.on("user_input_partial", ({ turnId, text }) => this.send({ type: "stt_chunk", turnId, transcript: text }));
    this.on("user_input_final", ({ turnId, text, confidence }) => {
      if (text.trim()) this.send({ type: "stt_output", turnId, transcript: text, confidence });
    });
    this.on("agent_text_delta", ({ turnId, delta }) => this.send({ type: "agent_chunk", turnId, text: delta }));
    this.on("agent_finished", ({ turnId }) => this.send({ type: "agent_end", turnId }));
    this.on("agent_client_message", ({ turnId, payload }) => this.send({ type: "client_message", turnId, payload }));
    this.on("agent_tool_call", ({ turnId, id, name, args }) =>
      this.send({ type: "agent_tool_call", turnId, id, name, args }),
    );
    this.on("agent_tool_result", ({ turnId, id, result }) =>
      this.send({ type: "agent_tool_result", turnId, id, result }),
    );
    this.on("tool_call_cue", ({ phase, turnId, toolId, toolName, afterMs }) =>
      this.send({ type: `tool_call_${phase}`, turnId, toolId, toolName, afterMs }),
    );
    this.on("error", ({ stage, category, message }) =>
      this.send({ type: "error", component: stage, category, message }),
    );
  }

  private wireAssistantAudio(): void {
    const { bus } = this.session;
    this.disposers.push(
      bus.on("tts.audio", ({ contextId, audio, sampleRateHz, encoding = "pcm_s16le" }) => {
        if (this.interruptedContextIds.has(contextId)) return;
        if (encoding !== "pcm_s16le") throw new Error(`WebRTC peers take PCM16 assistant audio, got ${encoding}`);
        const pcm16 = resampleAudioBytes(audio, sampleRateHz, this.outputSampleRateHz, this.outboundResamplers);
        if (pcm16.byteLength === 0) return;
        this.announce(contextId);
        this.peer.sendAudioPcm16(pcm16, this.outputSampleRateHz, contextId);
      }),
      bus.on("tts.end", ({ contextId }) => {
        if (!this.interruptedContextIds.has(contextId)) this.send({ type: "tts_end", turnId: contextId });
      }),
      bus.on("interrupt.tts", ({ contextId }) => {
        this.interruptedContextIds.add(contextId);
        this.peer.clearAudio?.(contextId);
        this.send({ type: "audio_clear", turnId: contextId, reason: "barge_in" });
        this.send({
          type: "agent_interrupted",
          turnId: contextId,
          reason: "barge_in",
          text: this.committedText(contextId, "assistant"),
        });
      }),
    );
  }

  private announce(contextId: string): void {
    announceTurnEpoch(this.turnEpochs, contextId, (message) => {
      this.send(message);
      return true;
    });
  }

  private committedText(contextId: string, role: "user" | "assistant"): string | undefined {
    const messages = this.session.committedTranscript(contextId).filter((message) => message.role === role);
    return messages.at(-1)?.text || undefined;
  }

  private on<K extends keyof VoiceAgentSessionEvents>(event: K, handler: VoiceAgentSessionEvents[K]): void {
    this.session.on(event, handler);
    this.disposers.push(() => this.session.off(event, handler));
  }

  private send(message: object): void {
    if (!this.closed) this.peer.sendControlJson(JSON.stringify(message));
  }
}

export interface CloudflareRealtimeOffer {
  readonly appId: string;
  readonly apiToken: string;
  readonly sessionId?: string;
  readonly offerSdp: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface CloudflareRealtimeAnswer {
  readonly sessionId: string;
  readonly answerSdp: string;
  readonly tracks: ReadonlyArray<{ readonly mid: string; readonly trackName: string }>;
}

export async function exchangeCloudflareRealtimeOffer(opts: CloudflareRealtimeOffer): Promise<CloudflareRealtimeAnswer> {
  const tracks = publishedTracks(opts.offerSdp);
  if (tracks.length === 0) throw new Error("Cloudflare Realtime needs an offer that sends at least one media track");
  const sessionId = opts.sessionId ?? requiredField(await callRealtime(opts, "sessions/new"), "sessionId");
  const response = await callRealtime(opts, `sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
    sessionDescription: { type: "offer", sdp: opts.offerSdp },
    tracks: tracks.map((track) => ({ location: "local", ...track })),
  });
  for (const track of (response["tracks"] ?? []) as RealtimeResponse[]) assertRealtimeSuccess(track, "track");
  const answer = (response["sessionDescription"] ?? {}) as RealtimeResponse;
  return { sessionId, answerSdp: requiredField(answer, "sdp"), tracks };
}

type RealtimeResponse = Record<string, unknown>;

async function callRealtime(opts: CloudflareRealtimeOffer, path: string, body?: object): Promise<RealtimeResponse> {
  const url = `${opts.baseUrl ?? CLOUDFLARE_REALTIME_BASE_URL}/apps/${encodeURIComponent(opts.appId)}/${path}`;
  const request = opts.fetchImpl ?? fetch;
  const response = await request(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${opts.apiToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const payload = (await response.json().catch(() => ({}))) as RealtimeResponse;
  assertRealtimeSuccess(payload, `HTTP ${String(response.status)}`);
  if (!response.ok) throw new Error(`Cloudflare Realtime request failed (HTTP ${String(response.status)})`);
  return payload;
}

function assertRealtimeSuccess({ errorCode, errorDescription }: RealtimeResponse, source: string): void {
  if (!errorCode) return;
  throw new Error(`Cloudflare Realtime request failed (${source}): ${String(errorCode)} ${String(errorDescription ?? "")}`.trim());
}

function requiredField(payload: RealtimeResponse, field: string): string {
  const value = payload[field];
  if (typeof value !== "string" || value === "") throw new Error(`Cloudflare Realtime response is missing ${field}`);
  return value;
}

function publishedTracks(offerSdp: string): Array<{ readonly mid: string; readonly trackName: string }> {
  return offerSdp
    .split(/\r?\n(?=m=)/)
    .filter((section) => /^m=(audio|video) /.test(section) && !/^a=(recvonly|inactive)\r?$/m.test(section))
    .flatMap((section) => {
      const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
      if (mid === undefined) return [];
      return [{ mid, trackName: /^a=msid:\S+ (\S+)/m.exec(section)?.[1] ?? `track-${mid}` }];
    });
}
