export {
  BrowserAudioResampler,
  decodeBrowserAssistantAudio,
  encodeBrowserAudioEnvelopeFrame,
  encodeBrowserAudioFrame,
  float32ToPcm16,
  pcm16FrameSampleCount,
  type BrowserAssistantAudioMetadata,
  type BrowserAudioFrameOptions,
  type BrowserEnvelopeOptions,
  type EncodeBrowserAudioOptions,
  type SyrinxAudioJsonFrame,
} from "./audio.js";
export {
  createAudioWorkletCapture,
  openMicrophone,
  type AudioCaptureHandle,
  type AudioWorkletCaptureOptions,
  type MicrophoneOptions,
} from "./worklet-capture.js";

import {
  createBrowserOpusCodec,
  encodeBrowserOpusEnvelope,
  encodeBrowserPcmEnvelope,
  loadBrowserOpusModule,
  pickBrowserWireCodec,
  type BrowserOpusCodec,
  type BrowserWireCodec,
} from "./browser-opus.js";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "@kuralle-syrinx/core/audio";
import { initMediaKernel } from "@kuralle-syrinx/media-wasm/browser";
import {
  SYRINX_AUDIO_ENVELOPE_NAME,
  TurnEpochMap,
  type AudioMode,
  type TurnEndOwner,
  type TurnEndReason,
} from "@kuralle-syrinx/core";
import {
  BrowserAudioResampler,
  decodeBrowserAssistantAudio,
  AudioJitterBuffer,
  type BrowserAssistantAudioMetadata,
  type EncodeBrowserAudioOptions,
  type AudioJitterBufferOptions,
} from "./audio.js";
import { BackgroundPlayer, type ClientBackground } from "./background-player.js";
import type { ClientTransport } from "./transport.js";
import { WebSocketClientTransport } from "./websocket-transport.js";

export type { ClientTransport, ClientTransportHandlers } from "./transport.js";
export type { ClientBackground, ClientBackgroundSound } from "./background-player.js";
export { WebSocketClientTransport } from "./websocket-transport.js";
export {
  WebRtcClientTransport,
  WhipSignalingAdapter,
  type WebRtcClientTransportOptions,
  type WebRtcSignalingAdapter,
  type WebRtcTransportStats,
  type WhipSignalingAdapterOptions,
} from "./webrtc-transport.js";
export {
  BROWSER_OPUS_FRAME_DURATION_MS,
  BROWSER_OPUS_SAMPLE_RATE_HZ,
  BROWSER_SUPPORTED_INPUT_CODECS,
  createBrowserOpusCodec,
  encodeBrowserOpusEnvelope,
  encodeBrowserPcmEnvelope,
  loadBrowserOpusModule,
  pickBrowserWireCodec,
  type BrowserOpusCodec,
  type BrowserWireCodec,
} from "./browser-opus.js";

export type SyrinxStudioMessage =
  | {
      readonly type: "ready";
      readonly sessionId?: string;
      readonly turnId?: string;
      readonly turnEpoch?: number;
      readonly resumed?: boolean;
      readonly resumeWindowMs?: number;
      readonly audio?: {
        readonly inputSampleRateHz: number;
        readonly outputSampleRateHz: number;
        readonly encoding: "pcm_s16le" | "opus";
        readonly supportedInputCodecs?: readonly string[];
        readonly channels: 1;
        readonly targetFrameDurationMs?: number;
        readonly binaryEnvelope?: typeof SYRINX_AUDIO_ENVELOPE_NAME;
        readonly rawBinaryInput?: boolean;
      };
    }
  | { readonly type: "turn_change"; readonly turnId: string; readonly turnEpoch: number }
  | { readonly type: "speech_started"; readonly turnId?: string }
  | { readonly type: "speech_ended"; readonly turnId?: string }
  | { readonly type: "stt_chunk"; readonly turnId?: string; readonly transcript: string }
  | { readonly type: "stt_output"; readonly turnId?: string; readonly transcript: string; readonly confidence?: number }
  | { readonly type: "agent_chunk"; readonly turnId?: string; readonly text: string }
  | { readonly type: "agent_tool_call"; readonly turnId?: string; readonly id?: string; readonly name: string; readonly args?: unknown }
  | { readonly type: "agent_tool_result"; readonly turnId?: string; readonly id?: string; readonly result?: unknown }
  | { readonly type: "client_message"; readonly turnId?: string; readonly payload: unknown }
  | { readonly type: "tool_call_started"; readonly turnId?: string; readonly toolId?: string; readonly toolName?: string }
  | { readonly type: "tool_call_delayed"; readonly turnId?: string; readonly toolId?: string; readonly toolName?: string; readonly afterMs?: number }
  | { readonly type: "tool_call_complete"; readonly turnId?: string; readonly toolId?: string; readonly toolName?: string }
  | { readonly type: "tool_call_failed"; readonly turnId?: string; readonly toolId?: string; readonly toolName?: string }
  | { readonly type: "agent_end"; readonly turnId?: string }
  | { readonly type: "agent_interrupted"; readonly turnId?: string; readonly reason?: string; readonly text?: string }
  | { readonly type: "audio_clear"; readonly turnId?: string; readonly reason?: string }
  | { readonly type: "tts_end"; readonly turnId?: string }
  | { readonly type: "turn_complete"; readonly turnId?: string; readonly transcript: string }
  | {
      readonly type: "tts_chunk";
      readonly turnId?: string;
      readonly sequence: number;
      readonly sampleRateHz: number;
      readonly encoding: "pcm_s16le" | "opus";
      readonly channels: 1;
      readonly byteLength: number;
      readonly durationMs: number;
    }
  | {
      readonly type: "metrics";
      readonly turnId?: string;
      readonly correlationId?: string;
      readonly ttfaMs?: number;
      readonly anchor?: "speech_end" | "eos";
      readonly unattributedMs?: number;
      readonly parts?: readonly TurnLatencyPart[];
      readonly eouDelayMs?: number;
      readonly retrievalMs?: number;
      readonly llmTtftMs?: number;
      readonly textAggregationMs?: number;
      readonly ttsTtfbMs?: number;
      readonly queuedMs?: number;
      readonly llmCallCount?: number;
      readonly fillerUsed?: boolean;
      readonly backchannelUsed?: boolean;
      readonly speechEndMs?: number;
      readonly textReadyMs?: number;
      readonly firstAudioByteMs?: number;
      readonly firstAudioPlayedMs?: number;
      readonly lastAudioPlayedMs?: number;
      readonly ttfaPlayedMs?: number;
      readonly endpointingOwner?: TurnEndOwner;
      readonly endpointingReason?: TurnEndReason;
    }
  | { readonly type: "error"; readonly component?: string; readonly category?: string; readonly message: string };

export interface TurnLatencyPart {
  readonly name: string;
  readonly ms: number;
  readonly owner: string;
}

type SyrinxReadyAudio = Extract<SyrinxStudioMessage, { readonly type: "ready" }>["audio"];

export type SyrinxBrowserClientEvent =
  | { readonly type: "open" }
  | { readonly type: "close"; readonly code: number; readonly reason: string }
  | { readonly type: "error"; readonly error: Event | Error }
  | { readonly type: "message"; readonly message: SyrinxStudioMessage }
  | { readonly type: "audio"; readonly data: ArrayBuffer; readonly metadata?: BrowserAssistantAudioMetadata }
  | { readonly type: "reconnecting"; readonly attempt: number; readonly delayMs: number }
  | { readonly type: "reconnected"; readonly attempt: number }
  | { readonly type: "resumed" };

export type SyrinxBrowserClientHandler = (event: SyrinxBrowserClientEvent) => void;

export interface SyrinxBrowserClientOptions {
  readonly url: string;
  readonly protocols?: string | readonly string[];
  readonly transport?: ClientTransport;
  readonly reconnect?: false | {
    readonly maxAttempts?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly minStableMs?: number;
    readonly maxQuickFailures?: number;
  };
  readonly keepaliveIntervalMs?: number | false;
  readonly audioContext?: AudioContext;
  readonly background?: ClientBackground;
  readonly audioMode?: AudioMode;
  readonly jitterBuffer?: Omit<AudioJitterBufferOptions, "sampleRateHz">;
  readonly bargeIn?: false | {
    readonly minSpeechMs?: number;
    readonly thresholdFactor?: number;
    readonly minRms?: number;
  };
}

const RECONNECT_MAX_ATTEMPTS = 10;
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const RECONNECT_MIN_STABLE_MS = 5_000;
const RECONNECT_MAX_QUICK_FAILURES = 3;
const KEEPALIVE_INTERVAL_MS = 10_000;

const ENDPOINTING_OWNERS = new Set<string>(["provider_stt", "smart_turn", "timer", "text"]);
const ENDPOINTING_REASONS = new Set<string>(["end_of_speech", "force_finalized", "typed"]);
const ANCHORS = new Set<string>(["speech_end", "eos"]);

export class SyrinxBrowserClient {
  private readonly transport: ClientTransport;
  private readonly handlers = new Set<SyrinxBrowserClientHandler>();
  private audioSequence = 0;
  private readonly turnEpochs = new TurnEpochMap("client");
  private currentContextId: string | undefined;
  private currentSessionId: string | null = null;
  private cleanClose = false;
  private reconnectAttempt = 0;
  private quickFailures = 0;
  private openedAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private playoutProgressTimer: ReturnType<typeof setInterval> | null = null;
  private lastProgressContextId: string | null = null;
  private jitterBuffer: AudioJitterBuffer | null = null;
  private readonly backgroundPlayer: BackgroundPlayer | null;
  private outputSampleRateHz = 16000;
  private wireCodec: BrowserWireCodec = "pcm_s16le";
  private inputSampleRateHz = 16000;
  private opusCodec: BrowserOpusCodec | null = null;
  private opusLoadFailed = false;
  private codecNegotiation: Promise<void> | null = null;
  private uplinkCodecDecided = false;
  private pendingUplink: Array<() => void> = [];
  private readonly micResamplers = new Map<string, BrowserAudioResampler>();
  private readonly uplinkResamplers = new Map<string, BrowserAudioResampler>();
  private readonly downlinkResamplers = new Map<string, BrowserAudioResampler>();
  private bargeInNoiseFloorRms = 0.005;
  private bargeInSpeechMs = 0;
  private bargeInInterruptSent = false;

  constructor(private readonly options: SyrinxBrowserClientOptions) {
    this.transport = options.transport ?? new WebSocketClientTransport({ protocols: options.protocols });
    this.transport.setHandlers({
      onOpen: () => this.handleTransportOpen(),
      onClose: (code, reason) => this.handleTransportClose(code, reason),
      onError: (error) => this.emit({ type: "error", error }),
      onMessage: (data) => this.handleTransportMessage(data),
      onAudio: (data) => this.handleTransportAudio(data),
    });
    this.backgroundPlayer =
      options.audioContext && options.background ? new BackgroundPlayer(options.audioContext, options.background) : null;
    if (options.audioContext) {
      this.jitterBuffer = new AudioJitterBuffer(options.audioContext, {
        sampleRateHz: this.outputSampleRateHz,
        ...options.jitterBuffer,
      });
    }
  }

  get connected(): boolean {
    return this.transport.connected;
  }

  get sessionId(): string | null {
    return this.currentSessionId;
  }

  on(handler: SyrinxBrowserClientHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  connect(): void {
    if (this.transport.connected) return;
    this.cleanClose = false;
    this.cancelReconnect();
    void loadBrowserOpusModule().catch(() => undefined);
    void initMediaKernel().catch((error: unknown) => {
      console.warn("SyrinxBrowserClient: WebAssembly audio kernel unavailable, resampling in JavaScript", error);
    });
    this.openTransport();
  }

  close(code?: number, reason?: string): void {
    this.cleanClose = true;
    this.cancelReconnect();
    this.stopKeepalive();
    this.jitterBuffer?.clear();
    this.backgroundPlayer?.stop();
    for (const resamplers of [this.micResamplers, this.uplinkResamplers, this.downlinkResamplers]) {
      for (const resampler of resamplers.values()) resampler.close();
      resamplers.clear();
    }
    this.replaceOpusCodec(null);
    this.wireCodec = "pcm_s16le";
    this.transport.disconnect(code, reason);
  }

  sendAudioPcm(
    audio: ArrayBuffer | ArrayBufferView,
    sampleRateHz: number,
    options: { readonly contextId?: string; readonly sequence?: number } = {},
  ): void {
    const bytes = ArrayBuffer.isView(audio)
      ? new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength)
      : new Uint8Array(audio);
    if (bytes.byteLength % 2 !== 0) throw new Error("PCM16 audio payload must contain an even number of bytes");
    const sampleRate = readPositiveSampleRate(sampleRateHz);
    if (options.sequence !== undefined) {
      this.assertAudioSequenceCanAdvance(options.sequence);
    }
    this.observeUplinkForBargeIn(rmsFromPcm16Bytes(bytes), (bytes.byteLength / 2 / sampleRate) * 1000);
    this.scheduleUplink(() => {
      for (const frame of this.encodeUplinkPcm(bytes, sampleRate, options)) {
        this.requireOpenTransport().sendAudio(frame);
      }
    });
  }

  sendAudioBase64(
    audio: string,
    sampleRateHz: number,
    options: { readonly contextId?: string; readonly sequence?: number } = {},
  ): void {
    this.sendJson({
      type: "audio",
      audio,
      sampleRateHz,
      contextId: options.contextId,
      sequence: this.nextAudioSequence(options.sequence),
    });
  }

  sendFloat32Audio(input: Float32Array, options: EncodeBrowserAudioOptions): void {
    if (options.sequence !== undefined) {
      this.assertAudioSequenceCanAdvance(options.sequence);
    }
    const pcm = resamplerFor(this.micResamplers, options.fromSampleRateHz, options.toSampleRateHz).process(input);
    if (pcm.length === 0) return;
    this.sendAudioPcm(pcm, options.toSampleRateHz, options);
  }

  sendText(text: string): void {
    this.sendJson({ type: "text", text });
  }

  private observeUplinkForBargeIn(rms: number, durationMs: number): void {
    const config = this.options.bargeIn;
    if (config === false) return;
    const minSpeechMs = config?.minSpeechMs ?? 280;
    const thresholdFactor = config?.thresholdFactor ?? 3;
    const minRms = config?.minRms ?? 0.015;

    const playingOut = this.jitterBuffer?.isPlayingOut ?? false;
    if (!playingOut) {
      this.bargeInSpeechMs = 0;
      this.bargeInInterruptSent = false;
    }

    const threshold = Math.max(minRms, this.bargeInNoiseFloorRms * thresholdFactor);
    if (rms < threshold) {
      this.bargeInNoiseFloorRms = this.bargeInNoiseFloorRms * 0.95 + rms * 0.05;
      this.bargeInSpeechMs = 0;
      return;
    }

    if (!playingOut || this.bargeInInterruptSent) return;
    this.bargeInSpeechMs += durationMs;
    if (this.bargeInSpeechMs < minSpeechMs) return;
    this.bargeInInterruptSent = true;
    const assistantContextId = this.jitterBuffer?.activeContextId ?? undefined;
    this.sendJson({ type: "client_interrupt", ...(assistantContextId ? { assistantContextId } : {}) });
  }

  sendJson(value: unknown): void {
    this.transport.sendJson(value);
  }

  private openTransport(): void {
    this.uplinkCodecDecided = false;
    const url = this.currentSessionId !== null
      ? buildResumeUrl(this.options.url, this.currentSessionId)
      : this.options.url;
    this.transport.connect(url);
  }

  private handleTransportOpen(): void {
    this.openedAt = Date.now();
    if (this.reconnectAttempt > 0) {
      const attempt = this.reconnectAttempt;
      this.reconnectAttempt = 0;
      this.emit({ type: "reconnected", attempt });
    } else {
      this.emit({ type: "open" });
    }
    this.startKeepalive();
    this.startPlayoutProgressReporting();
  }

  private handleTransportClose(code: number, reason: string): void {
    this.stopKeepalive();
    this.stopPlayoutProgressReporting();
    if (!this.cleanClose) {
      this.jitterBuffer?.clear();
    }
    if (this.cleanClose) {
      this.giveUp(code, reason);
      return;
    }
    this.scheduleReconnect(code, reason);
  }

  private handleTransportMessage(data: unknown): void {
    this.handleJsonMessage(data);
  }

  private handleTransportAudio(data: ArrayBuffer): void {
    this.handleBinaryMessage(data);
  }

  private giveUp(code: number, reason: string): void {
    this.backgroundPlayer?.stop();
    this.emit({ type: "close", code, reason });
  }

  private scheduleReconnect(code: number, reason: string): void {
    const opts = this.options.reconnect;
    if (opts === false) {
      this.giveUp(code, reason);
      return;
    }

    const maxAttempts = opts?.maxAttempts ?? RECONNECT_MAX_ATTEMPTS;
    const baseDelayMs = opts?.baseDelayMs ?? RECONNECT_BASE_DELAY_MS;
    const maxDelayMs = opts?.maxDelayMs ?? RECONNECT_MAX_DELAY_MS;
    const minStableMs = opts?.minStableMs ?? RECONNECT_MIN_STABLE_MS;
    const maxQuickFailures = opts?.maxQuickFailures ?? RECONNECT_MAX_QUICK_FAILURES;

    const opened = this.openedAt > 0;
    const stable = opened && Date.now() - this.openedAt >= minStableMs;
    this.openedAt = 0;
    if (stable) {
      this.quickFailures = 0;
    } else if (opened) {
      this.quickFailures += 1;
      if (this.quickFailures >= maxQuickFailures) {
        this.quickFailures = 0;
        this.giveUp(code, reason);
        return;
      }
    }

    this.reconnectAttempt += 1;

    if (maxAttempts > 0 && this.reconnectAttempt > maxAttempts) {
      this.giveUp(code, reason);
      return;
    }

    const exponential = Math.min(baseDelayMs * Math.pow(2, this.reconnectAttempt - 1), maxDelayMs);
    const jitter = exponential * 0.2 * Math.random();
    const delayMs = Math.round(exponential + jitter);

    this.emit({ type: "reconnecting", attempt: this.reconnectAttempt, delayMs });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.cleanClose) return;
      this.openTransport();
    }, delayMs);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.quickFailures = 0;
    this.openedAt = 0;
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    const intervalMs = this.options.keepaliveIntervalMs;
    if (intervalMs === false) return;
    const ms = typeof intervalMs === "number" && intervalMs > 0 ? intervalMs : KEEPALIVE_INTERVAL_MS;
    this.keepaliveTimer = setInterval(() => {
      if (this.transport.connected) {
        try {
          this.transport.sendJson({ type: "ping" });
        } catch (error) {
          this.stopKeepalive();
          this.emit({
            type: "error",
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      } else {
        this.stopKeepalive();
      }
    }, ms);
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private startPlayoutProgressReporting(): void {
    this.stopPlayoutProgressReporting();
    if (!this.jitterBuffer) return;
    this.playoutProgressTimer = setInterval(() => {
      const jitter = this.jitterBuffer;
      if (!jitter || !this.transport.connected) return;
      const contextId = jitter.activeContextId ?? this.lastProgressContextId;
      if (!contextId) return;
      const complete = jitter.isPlayoutComplete(contextId);
      try {
        this.sendJson({
          type: "playout_progress",
          contextId,
          playedOutMs: Math.round(jitter.playedOutMs(contextId)),
          complete,
        });
      } catch {
        this.stopPlayoutProgressReporting();
        return;
      }
      this.lastProgressContextId = complete ? null : contextId;
    }, 200);
  }

  private stopPlayoutProgressReporting(): void {
    if (this.playoutProgressTimer !== null) {
      clearInterval(this.playoutProgressTimer);
      this.playoutProgressTimer = null;
    }
    this.lastProgressContextId = null;
  }

  private handleJsonMessage(data: unknown): void {
    if (typeof data !== "string") return;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (isRecord(parsed) && typeof parsed["type"] === "string" && parsed["type"].startsWith("cf_agent")) {
        return;
      }
      const message = parseStudioMessage(parsed);
      if (message.type === "ready") {
        this.backgroundPlayer?.start();
        if (message.sessionId !== undefined) this.currentSessionId = message.sessionId;
        this.turnEpochs.clear();
        this.currentContextId = message.turnId;
        if (message.turnId !== undefined && message.turnEpoch !== undefined) {
          this.turnEpochs.register(message.turnEpoch, message.turnId);
        }
        if (message.audio?.outputSampleRateHz && message.audio.outputSampleRateHz !== this.outputSampleRateHz) {
          this.outputSampleRateHz = message.audio.outputSampleRateHz;
          if (this.options.audioContext) {
            this.jitterBuffer = new AudioJitterBuffer(this.options.audioContext, {
              sampleRateHz: this.outputSampleRateHz,
              ...this.options.jitterBuffer,
            });
          }
        }
        if (message.audio?.supportedInputCodecs?.includes("opus") && !this.opusLoadFailed) {
          this.codecNegotiation = this.negotiateWireCodec(message.audio).finally(() => {
            this.codecNegotiation = null;
            this.flushPendingUplink();
          });
        } else {
          void this.negotiateWireCodec(message.audio).finally(() => {
            this.flushPendingUplink();
          });
        }
      }
      if (message.type === "turn_change") {
        this.turnEpochs.register(message.turnEpoch, message.turnId);
        this.currentContextId = message.turnId;
      }
      if ((message.type === "audio_clear" || message.type === "agent_interrupted") && this.jitterBuffer) {
        this.jitterBuffer.clear(message.turnId);
        this.backgroundPlayer?.voiceCleared();
      }
      if (message.type === "turn_complete") this.backgroundPlayer?.replyPending();
      if (message.type === "speech_started" || message.type === "tts_end" || message.type === "error") {
        this.backgroundPlayer?.replySettled();
      }
      this.emit({ type: "message", message });
      if (message.type === "ready" && message.resumed === true) {
        this.emit({ type: "resumed" });
      }
    } catch (err) {
      this.emit({ type: "error", error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  private handleBinaryMessage(data: ArrayBuffer): void {
    try {
      const audio = decodeBrowserAssistantAudio(data, this.opusCodec, (epoch) => this.contextIdForEpoch(epoch));
      if (audio.data.byteLength === 0) return;
      let pcmData = audio.data;
      const wireRate = audio.metadata?.sampleRateHz;
      if (wireRate !== undefined && wireRate !== this.outputSampleRateHz) {
        const samples = pcm16BytesToSamples(new Uint8Array(pcmData));
        const resampled = pcm16SamplesToBytes(
          resamplerFor(this.downlinkResamplers, wireRate, this.outputSampleRateHz).processPcm16(samples),
        );
        const copy = new Uint8Array(resampled.byteLength);
        copy.set(resampled);
        pcmData = copy.buffer;
      }
      this.handleAudioData(pcmData, audio.metadata);
    } catch (err) {
      this.emit({ type: "error", error: err instanceof Error ? err : new Error(String(err)) });
    }
  }

  private contextIdForEpoch(turnEpoch: number): string | undefined {
    if (turnEpoch === 0) return this.currentContextId;
    const contextId = this.turnEpochs.contextIdFor(turnEpoch);
    if (contextId === undefined) {
      throw new Error(`Assistant audio turnEpoch ${String(turnEpoch)} was never announced with turn_change`);
    }
    return contextId;
  }

  private turnEpochFor(contextId: string | undefined): number {
    if (!contextId) return 0;
    if (!this.turnEpochs.has(contextId)) {
      this.sendJson({ type: "turn_change", turnId: contextId, turnEpoch: this.turnEpochs.epochFor(contextId) });
    }
    return this.turnEpochs.epochFor(contextId);
  }

  private scheduleUplink(send: () => void): void {
    if (!this.uplinkCodecDecided || this.codecNegotiation) {
      this.pendingUplink.push(send);
      return;
    }
    send();
  }

  private flushPendingUplink(): void {
    this.uplinkCodecDecided = true;
    const pending = this.pendingUplink;
    this.pendingUplink = [];
    for (const run of pending) run();
  }

  private async negotiateWireCodec(audio: SyrinxReadyAudio): Promise<void> {
    if (!audio) return;
    this.inputSampleRateHz = audio.inputSampleRateHz;
    const supported = audio.supportedInputCodecs;
    if (!supported?.includes("opus") || this.opusLoadFailed) {
      this.wireCodec = "pcm_s16le";
      this.reportDownlinkCodecCapability();
      return;
    }
    try {
      const codec = await createBrowserOpusCodec({ mode: this.options.audioMode });
      if (this.cleanClose) {
        codec.close();
        return;
      }
      this.replaceOpusCodec(codec);
      this.wireCodec = pickBrowserWireCodec(supported, true);
    } catch {
      this.opusLoadFailed = true;
      this.replaceOpusCodec(null);
      this.wireCodec = "pcm_s16le";
    }
    this.reportDownlinkCodecCapability();
  }

  private replaceOpusCodec(codec: BrowserOpusCodec | null): void {
    this.opusCodec?.close();
    this.opusCodec = codec;
  }

  private reportDownlinkCodecCapability(): void {
    if (!this.transport.connected) return;
    const downlinkEncoding = this.opusCodec ? "opus" : "pcm_s16le";
    const { audioMode } = this.options;
    this.sendJson({ type: "codec_capability", downlinkEncoding, ...(audioMode ? { audioMode } : {}) });
  }

  private encodeUplinkPcm(
    bytes: Uint8Array,
    sampleRateHz: number,
    options: { readonly contextId?: string; readonly sequence?: number },
  ): Uint8Array[] {
    const turnEpoch = this.turnEpochFor(options.contextId);
    const { audioMode } = this.options;
    if (this.wireCodec === "opus" && this.opusCodec) {
      const frames: Uint8Array[] = [];
      let seq: number | undefined = options.sequence;
      const samples = pcm16BytesToSamples(bytes);
      const wireSamples = sampleRateHz === this.opusCodec.sampleRateHz
        ? samples
        : resamplerFor(this.uplinkResamplers, sampleRateHz, this.opusCodec.sampleRateHz).processPcm16(samples);
      for (const opus of this.opusCodec.encodePcm16Frame(wireSamples, true)) {
        const sequence = this.nextAudioSequence(seq);
        frames.push(encodeBrowserOpusEnvelope(opus, this.opusCodec.sampleRateHz, { turnEpoch, sequence, audioMode }));
        seq = sequence;
      }
      return frames;
    }
    const sequence = this.nextAudioSequence(options.sequence);
    return [encodeBrowserPcmEnvelope(bytes, sampleRateHz, { turnEpoch, sequence, audioMode })];
  }

  private requireOpenTransport(): ClientTransport {
    if (!this.transport.connected) {
      throw new Error("SyrinxBrowserClient transport is not connected");
    }
    return this.transport;
  }

  private assertAudioSequenceCanAdvance(sequence: number): void {
    if (!Number.isInteger(sequence) || sequence < 0) {
      throw new Error("audio sequence must be a non-negative integer");
    }
    if (sequence <= this.audioSequence) {
      throw new Error(`audio sequence must increase monotonically: ${String(this.audioSequence)} -> ${String(sequence)}`);
    }
  }

  private nextAudioSequence(sequence: number | undefined): number {
    if (sequence !== undefined) {
      if (!Number.isInteger(sequence) || sequence < 0) throw new Error("audio sequence must be a non-negative integer");
      if (sequence <= this.audioSequence) {
        throw new Error(`audio sequence must increase monotonically: ${String(this.audioSequence)} -> ${String(sequence)}`);
      }
      this.audioSequence = Math.max(this.audioSequence, sequence);
      return sequence;
    }
    this.audioSequence += 1;
    return this.audioSequence;
  }

  private handleAudioData(data: ArrayBuffer, metadata?: BrowserAssistantAudioMetadata): void {
    if (this.jitterBuffer) {
      this.jitterBuffer.enqueue(data, metadata?.contextId);
      this.backgroundPlayer?.voice(
        new Int16Array(data),
        this.outputSampleRateHz,
        this.jitterBuffer.bufferedDurationMs / 1000,
      );
    }
    this.emit({ type: "audio", data, metadata });
  }

  private emit(event: SyrinxBrowserClientEvent): void {
    for (const handler of this.handlers) {
      handler(event);
    }
  }
}

function buildResumeUrl(baseUrl: string, sessionId: string): string {
  try {
    const url = new URL(baseUrl);
    url.searchParams.set("sessionId", sessionId);
    return url.toString();
  } catch {
    const sep = baseUrl.includes("?") ? "&" : "?";
    return `${baseUrl}${sep}sessionId=${encodeURIComponent(sessionId)}`;
  }
}

function readPositiveSampleRate(value: number): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error("sampleRateHz must be a positive integer");
  return value;
}

function parseStudioMessage(value: unknown): SyrinxStudioMessage {
  if (!isRecord(value)) throw new Error("Syrinx websocket message must be an object");
  const type = requiredString(value.type, "Syrinx websocket message type");
  if (type === "ready") {
    return {
      type,
      sessionId: optionalString(value.sessionId, "ready.sessionId"),
      turnId: optionalString(value.turnId, "ready.turnId"),
      turnEpoch: optionalNumber(value.turnEpoch, "ready.turnEpoch"),
      resumed: optionalBoolean(value.resumed, "ready.resumed"),
      resumeWindowMs: optionalNumber(value.resumeWindowMs, "ready.resumeWindowMs"),
      audio: parseReadyAudio(value.audio),
    };
  }
  if (type === "turn_change") {
    return {
      type,
      turnId: requiredString(value.turnId, "turn_change.turnId"),
      turnEpoch: requiredPositiveInteger(value.turnEpoch, "turn_change.turnEpoch"),
    };
  }
  if (type === "speech_started" || type === "speech_ended" || type === "agent_end" || type === "tts_end") {
    return { type, turnId: optionalString(value.turnId, `${type}.turnId`) };
  }
  if (type === "stt_chunk" || type === "stt_output") {
    return {
      type,
      turnId: optionalString(value.turnId, `${type}.turnId`),
      transcript: requiredString(value.transcript, `${type}.transcript`),
      ...(type === "stt_output" ? { confidence: optionalNumber(value.confidence, "stt_output.confidence") } : {}),
    } as SyrinxStudioMessage;
  }
  if (type === "agent_chunk") {
    return {
      type,
      turnId: optionalString(value.turnId, "agent_chunk.turnId"),
      text: requiredString(value.text, "agent_chunk.text"),
    };
  }
  if (type === "agent_tool_call") {
    return {
      type,
      turnId: optionalString(value.turnId, "agent_tool_call.turnId"),
      id: optionalString(value.id, "agent_tool_call.id"),
      name: requiredString(value.name, "agent_tool_call.name"),
      args: value.args,
    };
  }
  if (type === "agent_tool_result") {
    return {
      type,
      turnId: optionalString(value.turnId, "agent_tool_result.turnId"),
      id: optionalString(value.id, "agent_tool_result.id"),
      result: value.result,
    };
  }
  if (type === "client_message") {
    return {
      type,
      turnId: optionalString(value.turnId, "client_message.turnId"),
      payload: value.payload,
    };
  }
  if (
    type === "tool_call_started" ||
    type === "tool_call_delayed" ||
    type === "tool_call_complete" ||
    type === "tool_call_failed"
  ) {
    return {
      type,
      turnId: optionalString(value.turnId, `${type}.turnId`),
      toolId: optionalString(value.toolId, `${type}.toolId`),
      toolName: optionalString(value.toolName, `${type}.toolName`),
      ...(type === "tool_call_delayed" ? { afterMs: optionalNumber(value.afterMs, "tool_call_delayed.afterMs") } : {}),
    };
  }
  if (type === "agent_interrupted" || type === "audio_clear") {
    return {
      type,
      turnId: optionalString(value.turnId, `${type}.turnId`),
      reason: optionalString(value.reason, `${type}.reason`),
    };
  }
  if (type === "tts_chunk") {
    return {
      type,
      turnId: optionalString(value.turnId, "tts_chunk.turnId"),
      sequence: requiredNonNegativeInteger(value.sequence, "tts_chunk.sequence"),
      sampleRateHz: requiredPositiveInteger(value.sampleRateHz, "tts_chunk.sampleRateHz"),
      encoding: parseWireCodec(value.encoding, "tts_chunk.encoding"),
      channels: requiredLiteral(value.channels, 1, "tts_chunk.channels"),
      byteLength: requiredNonNegativeInteger(value.byteLength, "tts_chunk.byteLength"),
      durationMs: requiredNonNegativeInteger(value.durationMs, "tts_chunk.durationMs"),
    };
  }
  if (type === "metrics") {
    const endpointingOwner = optionalEndpointingEnum<TurnEndOwner>(
      value.endpointingOwner,
      ENDPOINTING_OWNERS,
    );
    const endpointingReason = optionalEndpointingEnum<TurnEndReason>(
      value.endpointingReason,
      ENDPOINTING_REASONS,
    );
    const anchor = optionalEndpointingEnum<"speech_end" | "eos">(value.anchor, ANCHORS);
    return {
      type,
      turnId: optionalString(value.turnId, "metrics.turnId"),
      correlationId: optionalString(value.correlationId, "metrics.correlationId"),
      ttfaMs: optionalNumber(value.ttfaMs, "metrics.ttfaMs"),
      unattributedMs: optionalNumber(value.unattributedMs, "metrics.unattributedMs"),
      eouDelayMs: optionalNumber(value.eouDelayMs, "metrics.eouDelayMs"),
      retrievalMs: optionalNumber(value.retrievalMs, "metrics.retrievalMs"),
      llmTtftMs: optionalNumber(value.llmTtftMs, "metrics.llmTtftMs"),
      textAggregationMs: optionalNumber(value.textAggregationMs, "metrics.textAggregationMs"),
      ttsTtfbMs: optionalNumber(value.ttsTtfbMs, "metrics.ttsTtfbMs"),
      queuedMs: optionalNumber(value.queuedMs, "metrics.queuedMs"),
      llmCallCount: optionalNumber(value.llmCallCount, "metrics.llmCallCount"),
      fillerUsed: optionalBoolean(value.fillerUsed, "metrics.fillerUsed"),
      backchannelUsed: optionalBoolean(value.backchannelUsed, "metrics.backchannelUsed"),
      speechEndMs: optionalNumber(value.speechEndMs, "metrics.speechEndMs"),
      textReadyMs: optionalNumber(value.textReadyMs, "metrics.textReadyMs"),
      firstAudioByteMs: optionalNumber(value.firstAudioByteMs, "metrics.firstAudioByteMs"),
      firstAudioPlayedMs: optionalNumber(value.firstAudioPlayedMs, "metrics.firstAudioPlayedMs"),
      lastAudioPlayedMs: optionalNumber(value.lastAudioPlayedMs, "metrics.lastAudioPlayedMs"),
      ttfaPlayedMs: optionalNumber(value.ttfaPlayedMs, "metrics.ttfaPlayedMs"),
      ...(Array.isArray(value.parts) ? { parts: value.parts.map(parseTurnLatencyPart) } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      ...(endpointingOwner !== undefined ? { endpointingOwner } : {}),
      ...(endpointingReason !== undefined ? { endpointingReason } : {}),
    };
  }
  if (type === "error") {
    return {
      type,
      component: optionalString(value.component, "error.component"),
      category: optionalString(value.category, "error.category"),
      message: requiredString(value.message, "error.message"),
    };
  }
  if (type === "turn_complete") {
    return {
      type,
      turnId: optionalString(value.turnId, "turn_complete.turnId"),
      transcript: typeof value.transcript === "string" ? value.transcript : "",
    };
  }
  throw new Error(`Unsupported Syrinx websocket message type: ${type}`);
}

function parseReadyAudio(value: unknown): SyrinxReadyAudio {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error("ready.audio must be an object");
  return {
    inputSampleRateHz: requiredPositiveInteger(value.inputSampleRateHz, "ready.audio.inputSampleRateHz"),
    outputSampleRateHz: requiredPositiveInteger(value.outputSampleRateHz, "ready.audio.outputSampleRateHz"),
    encoding: parseWireCodec(value.encoding, "ready.audio.encoding"),
    supportedInputCodecs: parseSupportedInputCodecs(value.supportedInputCodecs),
    channels: requiredLiteral(value.channels, 1, "ready.audio.channels"),
    binaryEnvelope: value.binaryEnvelope === undefined
      ? undefined
      : requiredLiteral(value.binaryEnvelope, SYRINX_AUDIO_ENVELOPE_NAME, "ready.audio.binaryEnvelope"),
    rawBinaryInput: optionalBoolean(value.rawBinaryInput, "ready.audio.rawBinaryInput"),
  };
}

function parseWireCodec(value: unknown, name: string): BrowserWireCodec {
  if (value !== "pcm_s16le" && value !== "opus") throw new Error(`${name} must be pcm_s16le or opus`);
  return value;
}

function parseSupportedInputCodecs(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error("ready.audio.supportedInputCodecs must be an array of strings");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTurnLatencyPart(value: unknown): TurnLatencyPart {
  if (!isRecord(value)) throw new Error("metrics.parts must contain objects");
  return {
    name: requiredString(value.name, "metrics.parts.name"),
    ms: requiredNumber(value.ms, "metrics.parts.ms"),
    owner: requiredString(value.owner, "metrics.parts.owner"),
  };
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function rmsFromPcm16Bytes(bytes: Uint8Array): number {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount === 0) return 0;
  const samples = new Int16Array(bytes.buffer, bytes.byteOffset, sampleCount);
  let sumSquares = 0;
  for (const sample of samples) {
    const normalized = sample / 32768;
    sumSquares += normalized * normalized;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

function resamplerFor(
  cache: Map<string, BrowserAudioResampler>,
  fromSampleRateHz: number,
  toSampleRateHz: number,
): BrowserAudioResampler {
  const key = `${String(fromSampleRateHz)}:${String(toSampleRateHz)}`;
  let resampler = cache.get(key);
  if (!resampler) {
    resampler = new BrowserAudioResampler(fromSampleRateHz, toSampleRateHz);
    cache.set(key, resampler);
  }
  return resampler;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requiredString(value, name);
}

function requiredPositiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function requiredNonNegativeInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function optionalNumber(value: unknown, name: string): number | undefined {
  return value === undefined ? undefined : requiredNumber(value, name);
}

function requiredNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
  return value;
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}

function optionalEndpointingEnum<T extends string>(value: unknown, allowed: ReadonlySet<string>): T | undefined {
  return typeof value === "string" && allowed.has(value) ? (value as T) : undefined;
}

function requiredLiteral<T extends string | number>(value: unknown, expected: T, name: string): T {
  if (value !== expected) throw new Error(`${name} must be ${String(expected)}`);
  return expected;
}
