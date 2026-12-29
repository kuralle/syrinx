import {
  applyQueryParams,
  audioBytesPerSample,
  optionalStringConfig,
  readPlainObject,
  readProviderRetryConfig,
  requireStringConfig,
  Route,
  type AudioCapabilities,
  type AudioEncoding,
  type PipelineBus,
  type PluginConfig,
  type SttReconfigure,
  type SttReconfigurePartial,
  type VoicePlugin,
} from "@kuralle-syrinx/core";
import { deepgramAudioFormat } from "./audio-format.js";
import {
  defaultNodeSocketFactory,
  startStreamingSttSession,
  type SttEvent,
  type SttProtocolHost,
  type SttWireProtocol,
  type StreamingSttSession,
} from "@kuralle-syrinx/stt-core";
import type { SocketData, SocketFactory } from "@kuralle-syrinx/ws";

interface ProviderTranscriptState {
  lastInterimTranscript: string;
  lastInterimConfidence: number;
  finalTranscriptParts: string[];
  finalConfidence: number;
}

const MAX_RETIRED_CONTEXTS = 256;

function boundedAdd(set: Set<string>, value: string, cap: number): void {
  set.add(value);
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

type MetricSink = (contextId: string, name: string, value: unknown) => void;

interface DeepgramNovaProtocolConfig {
  readonly model: string;
  readonly language: string;
  readonly sampleRate: number;
  readonly encoding: AudioEncoding;
  readonly vadEvents: boolean;
  readonly confidenceThreshold: number;
  readonly finalizeOnSpeechFinal: boolean;
  readonly emitEosOnFinal: boolean;
  readonly providerFinalizeTimeoutMs: number;
  readonly finalizeResetThreshold: number;
  readonly finalizeTimeoutFallback: boolean;
  readonly getContextId: () => string;
  readonly onMetric: MetricSink;
}

class DeepgramSttWireProtocol implements SttWireProtocol {
  private host: SttProtocolHost | null = null;
  private transcriptStateByContextId = new Map<string, ProviderTranscriptState>();
  private finalizeRequestedContextIds = new Set<string>();
  private finalizedContextIds = new Set<string>();
  private speechFinalContextIds = new Set<string>();
  private ignoreNextProviderFinalContextIds = new Set<string>();
  private providerFinalizeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private providerFinalizeCorrelationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingProviderFinalizeContextIds: string[] = [];
  private audioStatsByContextId = new Map<
    string,
    {
      bytes: number;
      chunks: number;
      firstSentAtMs: number;
      lastSentAtMs: number;
      billedBytes?: number;
    }
  >();
  private consecutiveFinalizeTimeouts = 0;
  private currentLanguage: string;

  constructor(private readonly cfg: DeepgramNovaProtocolConfig) {
    this.currentLanguage = cfg.language;
  }

  setLanguage(language: string): void {
    this.currentLanguage = language;
  }

  attach(host: SttProtocolHost): void {
    this.host = host;
  }

  encodeAudio(audio: Uint8Array): readonly SocketData[] {
    this.recordAudioSent(this.cfg.getContextId(), audio.byteLength);
    return [audio];
  }

  encodeFinalize(contextId: string): readonly SocketData[] {
    if (!contextId || this.finalizedContextIds.has(contextId)) return [];
    return [JSON.stringify({ type: "Finalize" })];
  }

  onFinalizeSent(contextId: string): void {
    if (!contextId || this.finalizedContextIds.has(contextId)) return;
    this.finalizeRequestedContextIds.add(contextId);
    this.host?.emit({ type: "finalize_status", contextId, status: "pending" });
    this.trackPendingProviderFinalize(contextId);
    this.pushMetric(contextId, "stt_provider_finalize_requested", this.audioStats(contextId));

    if (!this.cfg.emitEosOnFinal && this.hasFinalTranscript(contextId)) {
      this.scheduleProviderFinalizeCorrelationExpiry(contextId);
      return;
    }

    this.clearProviderFinalizeTimer(contextId);
    if (this.cfg.providerFinalizeTimeoutMs <= 0) return;
    const timer = setTimeout(() => {
      this.providerFinalizeTimers.delete(contextId);
      this.handleProviderFinalizeTimeout(contextId);
    }, this.cfg.providerFinalizeTimeoutMs);
    this.providerFinalizeTimers.set(contextId, timer);
  }

  encodeClose(): readonly SocketData[] {
    if (this.transcriptStateByContextId.size > 0) {
      this.pushMetric(
        this.cfg.getContextId(),
        "stt_pending_transcript_discarded_on_close",
        this.audioStats(this.cfg.getContextId()),
      );
    }
    this.clearAllProviderState({ keepFinalized: false });
    return [JSON.stringify({ type: "CloseStream" })];
  }

  onConnectionLost(): void {
    this.discardProviderStateForReconnect();
  }

  decode(data: SocketData, _isBinary: boolean): readonly SttEvent[] {
    if (typeof data !== "string") return [];
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data) as Record<string, unknown>;
    } catch (err) {
      return [
        {
          type: "error",
          contextId: this.cfg.getContextId(),
          error: new Error(
            `Deepgram STT provider sent malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
          ),
        },
      ];
    }

    if (isDeepgramProviderError(msg)) {
      return [
        {
          type: "error",
          contextId: this.cfg.getContextId(),
          error: deepgramProviderError(msg),
        },
      ];
    }

    if (msg["type"] === "SpeechStarted") {
      if (!this.cfg.vadEvents) return [];
      return [{ type: "speech_started", contextId: this.cfg.getContextId() }];
    }

    if (msg["type"] === "UtteranceEnd") {
      return this.handleUtteranceEnd();
    }

    const alt = providerAlternative(msg);
    if (!alt || typeof alt["transcript"] !== "string") return [];

    const transcript = alt["transcript"].trim();
    const confidence = typeof alt["confidence"] === "number" ? alt["confidence"] : 0;
    const fromFinalize = msg["from_finalize"] === true;
    const speechFinal = msg["speech_final"] === true;
    const providerContextId =
      msg["is_final"] === true
        ? this.contextIdForProviderFinal({ speechFinal, fromFinalize })
        : this.cfg.getContextId();
    if (this.finalizedContextIds.has(providerContextId)) return [];
    if (!transcript) return fromFinalize ? this.confirmSilentFinalize(providerContextId) : [];

    const state = this.transcriptState(providerContextId);
    state.lastInterimTranscript = transcript;
    state.lastInterimConfidence = confidence;

    if (this.cfg.confidenceThreshold > 0 && confidence < this.cfg.confidenceThreshold) {
      this.pushMetric(providerContextId, "stt_low_confidence", String(confidence));
      return [];
    }

    if (msg["is_final"] === true) {
      return this.handleIsFinal(providerContextId, transcript, confidence, {
        speechFinal,
        fromFinalize,
      });
    }

    return this.interimEvents(transcript, providerContextId, alt);
  }

  resetTurnTranscriptState(): void {
    this.resetPendingTranscript(this.cfg.getContextId());
  }

  private handleUtteranceEnd(): readonly SttEvent[] {
    const ctxId = this.cfg.getContextId();
    if (
      !this.cfg.emitEosOnFinal ||
      !ctxId ||
      this.finalizedContextIds.has(ctxId) ||
      !this.combinedFinalTranscript(ctxId)
    ) {
      return [];
    }
    this.pushMetric(ctxId, "deepgram.utterance_end_backstop", "1");
    return this.commitTurnComplete(ctxId);
  }

  private confirmSilentFinalize(contextId: string): readonly SttEvent[] {
    if (this.ignoreNextProviderFinalContextIds.delete(contextId)) return [];
    const requested = this.finalizeRequestedContextIds.has(contextId);
    const settled = this.resolveProviderFinalize(contextId);
    return this.cfg.emitEosOnFinal && requested ? [...settled, ...this.commitTurnComplete(contextId)] : settled;
  }

  private handleIsFinal(
    providerContextId: string,
    transcript: string,
    confidence: number,
    flags: { readonly speechFinal: boolean; readonly fromFinalize: boolean },
  ): readonly SttEvent[] {
    if (this.ignoreNextProviderFinalContextIds.delete(providerContextId)) {
      this.resetPendingTranscript(providerContextId);
      return [];
    }
    this.appendFinalSegment(providerContextId, transcript, confidence);
    if (flags.speechFinal) this.speechFinalContextIds.add(providerContextId);
    const finalizeRequested = this.finalizeRequestedContextIds.has(providerContextId);
    this.pushProviderFinalMetric(providerContextId, transcript, {
      confidence,
      speechFinal: flags.speechFinal,
      fromFinalize: flags.fromFinalize,
      finalizeRequested,
    });

    const events: SttEvent[] = [
      {
        type: "final",
        contextId: providerContextId,
        text: transcript,
        confidence,
        language: this.currentLanguage,
        provider: {
          name: "deepgram",
          model: this.cfg.model,
          region: "global",
          speechFinal: flags.speechFinal,
          fromFinalize: flags.fromFinalize,
          finalizeRequested,
        },
      },
    ];

    if (flags.speechFinal || flags.fromFinalize) {
      events.push(...this.resolveProviderFinalize(providerContextId));
    }
    if (
      this.cfg.emitEosOnFinal &&
      ((this.cfg.finalizeOnSpeechFinal && flags.speechFinal) ||
        (finalizeRequested && flags.fromFinalize))
    ) {
      events.push(...this.commitTurnComplete(providerContextId));
    }
    return events;
  }

  private interimEvents(
    transcript: string,
    contextId: string,
    alt: Record<string, unknown>,
  ): readonly SttEvent[] {
    const wordTimings = mapProviderWordTimings(alt);
    const events: SttEvent[] = [{ type: "interim", contextId, text: transcript }];
    events.push({
      type: "partial",
      contextId,
      text: transcript,
      ...(wordTimings ? { wordTimings } : {}),
    });
    return events;
  }

  private commitTurnComplete(contextId: string): readonly SttEvent[] {
    const transcript = this.combinedFinalTranscript(contextId);
    if (!transcript) return [];
    const settled = this.resolveProviderFinalize(contextId);
    boundedAdd(this.finalizedContextIds, contextId, MAX_RETIRED_CONTEXTS);
    this.consecutiveFinalizeTimeouts = 0;
    this.pushMetric(contextId, "stt_audio_sent", this.audioStats(contextId));
    this.audioStatsByContextId.delete(contextId);
    this.resetPendingTranscript(contextId);
    return [...settled, { type: "turn_complete", contextId, text: transcript }];
  }

  private handleProviderFinalizeTimeout(contextId: string): void {
    if (!this.finalizeRequestedContextIds.has(contextId) || this.finalizedContextIds.has(contextId)) {
      return;
    }
    this.pushMetric(contextId, "stt_provider_finalize_timeout", this.audioStats(contextId));

    if (this.cfg.finalizeTimeoutFallback) {
      const state = this.transcriptState(contextId);
      const fallbackText = this.combinedFinalTranscript(contextId) || state.lastInterimTranscript;
      if (fallbackText) {
        this.pushMetric(
          contextId,
          "stt_provider_finalize_timeout_fallback",
          this.audioStats(contextId),
        );
        this.ignoreNextProviderFinalContextIds.add(contextId);
        this.promoteFallbackFinal(
          fallbackText,
          state.finalConfidence || state.lastInterimConfidence,
          contextId,
        );
        this.resetPendingTranscript(contextId);
        return;
      }
      this.pushMetric(
        contextId,
        "stt_provider_finalize_timeout_empty_discard",
        this.audioStats(contextId),
      );
      this.discardUnconfirmedTurn(contextId);
      return;
    }

    this.discardUnconfirmedTurn(contextId);
    this.host?.emit({
      type: "error",
      contextId,
      error: new Error(
        "Deepgram STT Finalize timed out before speech_final/from_finalize confirmation",
      ),
    });
    this.consecutiveFinalizeTimeouts += 1;
    if (this.consecutiveFinalizeTimeouts >= this.cfg.finalizeResetThreshold) {
      this.consecutiveFinalizeTimeouts = 0;
      this.host?.reset();
    }
  }

  private promoteFallbackFinal(transcript: string, confidence: number, contextId: string): void {
    const settled = this.resolveProviderFinalize(contextId);
    boundedAdd(this.finalizedContextIds, contextId, MAX_RETIRED_CONTEXTS);
    this.consecutiveFinalizeTimeouts = 0;
    this.pushMetric(contextId, "stt_audio_sent", this.audioStats(contextId));
    this.host?.emit({
      type: "final",
      contextId,
      text: transcript,
      confidence,
      language: this.currentLanguage,
      speechFinal: true,
      provider: { name: "deepgram", model: this.cfg.model, region: "global" },
    });
    for (const event of settled) this.host?.emit(event);
    this.audioStatsByContextId.delete(contextId);
  }

  private discardUnconfirmedTurn(contextId: string): void {
    for (const event of this.resolveProviderFinalize(contextId)) this.host?.emit(event);
    this.speechFinalContextIds.delete(contextId);
    this.ignoreNextProviderFinalContextIds.add(contextId);
    this.audioStatsByContextId.delete(contextId);
    this.resetPendingTranscript(contextId);
  }

  private discardProviderStateForReconnect(): void {
    const contextId = this.cfg.getContextId();
    const discarded =
      this.transcriptStateByContextId.size > 0 ||
      this.finalizeRequestedContextIds.size > 0 ||
      this.audioStatsByContextId.size > 0 ||
      this.providerFinalizeTimers.size > 0 ||
      this.providerFinalizeCorrelationTimers.size > 0;
    this.clearAllProviderState({ keepFinalized: true });
    this.consecutiveFinalizeTimeouts = 0;
    if (discarded && contextId) {
      this.pushMetric(contextId, "stt_provider_reconnect_discarded_state", {});
    }
  }

  private clearAllProviderState(opts: { keepFinalized: boolean }): void {
    for (const timer of this.providerFinalizeTimers.values()) clearTimeout(timer);
    this.providerFinalizeTimers.clear();
    for (const timer of this.providerFinalizeCorrelationTimers.values()) clearTimeout(timer);
    this.providerFinalizeCorrelationTimers.clear();
    this.pendingProviderFinalizeContextIds = [];
    const unanswered = [...this.finalizeRequestedContextIds];
    this.finalizeRequestedContextIds.clear();
    for (const contextId of unanswered) this.host?.emit({ type: "finalize_status", contextId, status: "settled" });
    if (!opts.keepFinalized) this.finalizedContextIds.clear();
    this.speechFinalContextIds.clear();
    this.ignoreNextProviderFinalContextIds.clear();
    this.transcriptStateByContextId.clear();
    this.audioStatsByContextId.clear();
  }

  private appendFinalSegment(contextId: string, transcript: string, confidence: number): void {
    if (transcript.length === 0) return;
    const state = this.transcriptState(contextId);
    const last = state.finalTranscriptParts.at(-1);
    if (last !== transcript) {
      state.finalTranscriptParts.push(transcript);
    }
    state.finalConfidence = Math.max(state.finalConfidence, confidence);
  }

  private combinedFinalTranscript(contextId: string): string {
    return this.transcriptState(contextId)
      .finalTranscriptParts.join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  private resetPendingTranscript(contextId: string): void {
    this.transcriptStateByContextId.delete(contextId);
  }

  private transcriptState(contextId: string): ProviderTranscriptState {
    const existing = this.transcriptStateByContextId.get(contextId);
    if (existing) return existing;
    const next: ProviderTranscriptState = {
      lastInterimTranscript: "",
      lastInterimConfidence: 0,
      finalTranscriptParts: [],
      finalConfidence: 0,
    };
    this.transcriptStateByContextId.set(contextId, next);
    return next;
  }

  private hasFinalTranscript(contextId: string): boolean {
    const state = this.transcriptStateByContextId.get(contextId);
    return Boolean(state && state.finalTranscriptParts.length > 0);
  }

  private contextIdForProviderFinal(flags: {
    readonly speechFinal: boolean;
    readonly fromFinalize: boolean;
  }): string {
    const pending = this.pendingProviderFinalizeContextIds[0];
    if (pending && (flags.speechFinal || flags.fromFinalize)) return pending;
    return this.cfg.getContextId();
  }

  private trackPendingProviderFinalize(contextId: string): void {
    if (!this.pendingProviderFinalizeContextIds.includes(contextId)) {
      this.pendingProviderFinalizeContextIds.push(contextId);
    }
  }

  private removePendingProviderFinalize(contextId: string): void {
    this.pendingProviderFinalizeContextIds = this.pendingProviderFinalizeContextIds.filter(
      (ctxId) => ctxId !== contextId,
    );
  }

  private scheduleProviderFinalizeCorrelationExpiry(contextId: string): void {
    this.clearProviderFinalizeCorrelationTimer(contextId);
    if (this.cfg.providerFinalizeTimeoutMs <= 0) return;
    const timer = setTimeout(() => {
      for (const event of this.resolveProviderFinalize(contextId)) this.host?.emit(event);
    }, this.cfg.providerFinalizeTimeoutMs);
    this.providerFinalizeCorrelationTimers.set(contextId, timer);
  }

  private resolveProviderFinalize(contextId: string): readonly SttEvent[] {
    const requested = this.finalizeRequestedContextIds.delete(contextId);
    this.clearProviderFinalizeTimer(contextId);
    this.clearProviderFinalizeCorrelationTimer(contextId);
    this.removePendingProviderFinalize(contextId);
    return requested ? [{ type: "finalize_status", contextId, status: "settled" }] : [];
  }

  private recordAudioSent(contextId: string, byteLength: number): void {
    if (!contextId) return;
    const now = Date.now();
    const current = this.audioStatsByContextId.get(contextId) ?? {
      bytes: 0,
      chunks: 0,
      firstSentAtMs: now,
      lastSentAtMs: now,
    };
    current.bytes += byteLength;
    current.chunks += 1;
    current.lastSentAtMs = now;
    this.audioStatsByContextId.set(contextId, current);
  }

  private pushProviderFinalMetric(
    contextId: string,
    transcript: string,
    flags: {
      readonly confidence: number;
      readonly speechFinal: boolean;
      readonly fromFinalize: boolean;
      readonly finalizeRequested: boolean;
    },
  ): void {
    this.pushMetric(contextId, "stt_provider_final_segment", {
      ...this.audioStats(contextId),
      transcriptChars: transcript.length,
      confidence: flags.confidence,
      speechFinal: flags.speechFinal,
      fromFinalize: flags.fromFinalize,
      finalizeRequested: flags.finalizeRequested,
    });
  }

  private audioStats(contextId: string): Record<string, number> {
    const stats = this.audioStatsByContextId.get(contextId);
    if (!stats) {
      return {
        bytes: 0,
        chunks: 0,
        durationMs: 0,
        wallClockMs: 0,
      };
    }
    return {
      bytes: stats.bytes,
      chunks: stats.chunks,
      durationMs: Math.round((stats.bytes / audioBytesPerSample(this.cfg.encoding) / this.cfg.sampleRate) * 1000),
      wallClockMs: stats.lastSentAtMs - stats.firstSentAtMs,
    };
  }

  private pushMetric(contextId: string, name: string, value: unknown): void {
    this.cfg.onMetric(contextId, name, value);
  }

  private clearProviderFinalizeTimer(contextId: string): void {
    const timer = this.providerFinalizeTimers.get(contextId);
    if (!timer) return;
    clearTimeout(timer);
    this.providerFinalizeTimers.delete(contextId);
  }

  private clearProviderFinalizeCorrelationTimer(contextId: string): void {
    const timer = this.providerFinalizeCorrelationTimers.get(contextId);
    if (!timer) return;
    clearTimeout(timer);
    this.providerFinalizeCorrelationTimers.delete(contextId);
  }
}

const UTTERANCE_END_MS = 1_000;

export class DeepgramSTTPlugin implements VoicePlugin {
  readonly endpointingCapability = {
    owner: "provider_stt" as const,
    disableConfig: {
      emit_eos_on_final: false,
      finalize_on_speech_final: false,
    },
  };

  audioCapabilities: AudioCapabilities = {};

  private bus: PipelineBus | null = null;
  private session: StreamingSttSession | null = null;
  private protocol: DeepgramSttWireProtocol | null = null;
  private currentContextId = "";
  private model = "nova-3";
  private language = "en-US";
  private sampleRate = 16000;
  private endpointing = 300;
  private endpointUrl = "wss://api.deepgram.com/v1/listen";
  private smartFormat = true;
  private interimResults = true;
  private vadEvents = false;
  private utteranceEndMs = 0;
  private keyterms: readonly string[] = [];
  private encoding = "linear16";
  private channels = 1;
  private noDelay = true;
  private queryParams: Record<string, unknown> | undefined;
  private disposers: Array<() => void> = [];

  constructor(private readonly socketFactory?: SocketFactory) {}

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.bus = bus;
    const apiKey = requireStringConfig(config, "api_key");
    this.sampleRate = (config["sample_rate"] as number) ?? 16000;
    this.model = optionalStringConfig(config, "model") ?? "nova-3";
    this.language = optionalStringConfig(config, "language") ?? "en-US";
    this.endpointing = (config["endpointing"] as number) ?? 300;
    this.endpointUrl =
      optionalStringConfig(config, "endpoint_url") ?? "wss://api.deepgram.com/v1/listen";
    this.smartFormat = (config["smart_format"] as boolean) ?? true;
    this.interimResults = (config["interim_results"] as boolean) ?? true;
    this.vadEvents = (config["vad_events"] as boolean) ?? false;
    const confidenceThreshold = (config["confidence_threshold"] as number) ?? 0;
    const finalizeOnSpeechFinal = (config["finalize_on_speech_final"] as boolean) ?? true;
    const emitEosOnFinal = (config["emit_eos_on_final"] as boolean) ?? true;
    const utteranceEndMs =
      (config["utterance_end_ms"] as number) ?? (emitEosOnFinal && this.interimResults ? UTTERANCE_END_MS : 0);
    this.utteranceEndMs = utteranceEndMs > 0 ? Math.max(UTTERANCE_END_MS, utteranceEndMs) : 0;
    const providerFinalizeTimeoutMs = (config["provider_finalize_timeout_ms"] as number) ?? 1200;
    const finalizeResetThreshold = (config["finalize_reset_threshold"] as number) ?? 2;
    const finalizeTimeoutFallback = (config["finalize_timeout_fallback"] as boolean) ?? false;
    const keepAliveIntervalMs = (config["keep_alive_interval_ms"] as number) ?? 3000;
    {
      const raw = config["keyterm"];
      this.keyterms = Array.isArray(raw)
        ? raw.filter((t): t is string => typeof t === "string" && t.length > 0)
        : typeof raw === "string" && raw.length > 0
          ? [raw]
          : [];
    }
    this.encoding = optionalStringConfig(config, "encoding") ?? "linear16";
    this.channels =
      typeof config["channels"] === "number" && Number.isFinite(config["channels"])
        ? Math.max(1, Math.floor(config["channels"] as number))
        : 1;
    this.noDelay = (config["no_delay"] as boolean) ?? true;
    this.queryParams = readPlainObject(config["query_params"]);

    const audioFormat = deepgramAudioFormat(this.encoding, this.sampleRate);
    this.audioCapabilities = { supportedInputFormats: [audioFormat] };

    this.disposers.push(
      bus.on("stt.audio", (pkt: unknown) => {
        const audioPkt = pkt as { contextId?: string };
        if (audioPkt.contextId) this.currentContextId = audioPkt.contextId;
      }),
      bus.on("turn.change", (pkt: unknown) => {
        this.currentContextId = (pkt as { contextId: string }).contextId;
      }),
      bus.on("interrupt.stt", () => {
        this.protocol?.resetTurnTranscriptState();
      }),
    );

    this.protocol = new DeepgramSttWireProtocol({
      model: this.model,
      language: this.language,
      sampleRate: this.sampleRate,
      encoding: audioFormat.encoding,
      vadEvents: this.vadEvents,
      confidenceThreshold,
      finalizeOnSpeechFinal,
      emitEosOnFinal,
      providerFinalizeTimeoutMs,
      finalizeResetThreshold,
      finalizeTimeoutFallback,
      getContextId: () => this.currentContextId,
      onMetric: (contextId, name, value) => {
        bus.push(Route.Background, {
          kind: "metric.conversation",
          contextId,
          timestampMs: Date.now(),
          name,
          value: typeof value === "string" ? value : JSON.stringify(value),
        });
      },
    });

    this.session = await startStreamingSttSession(bus, {
      protocol: this.protocol,
      provider: { name: "deepgram", model: this.model, region: "global" },
      format: audioFormat,
      language: this.language,
      emitEosOnFinal,
      url: () => {
        const params = new URLSearchParams({
          encoding: this.encoding,
          sample_rate: String(this.sampleRate),
          interim_results: String(this.interimResults),
          endpointing: String(this.endpointing),
          smart_format: String(this.smartFormat),
          model: this.model,
          language: this.language,
          channels: String(this.channels),
          no_delay: String(this.noDelay),
          vad_events: String(this.vadEvents),
          ...(this.utteranceEndMs > 0 ? { utterance_end_ms: String(this.utteranceEndMs) } : {}),
        });
        for (const term of this.keyterms) params.append("keyterm", term);
        applyQueryParams(params, this.queryParams);
        const separator = this.endpointUrl.includes("?") ? "&" : "?";
        return `${this.endpointUrl}${separator}${params.toString()}`;
      },
      headers: { Authorization: `Token ${apiKey}` },
      socketFactory: this.socketFactory ?? (await defaultNodeSocketFactory()),
      retry: readProviderRetryConfig(config),
      replayBufferSize: (config["replay_buffer_size"] as number) ?? 64,
      keepAliveIntervalMs,
      keepAliveMessage: () => JSON.stringify({ type: "KeepAlive" }),
      metricPrefix: "stt.deepgram",
    });
  }

  get sttReconfigure(): SttReconfigure {
    return this;
  }

  reconfigure(partial: SttReconfigurePartial): void {
    let changed = false;
    if (partial.keyterms !== undefined) {
      this.keyterms = partial.keyterms;
      changed = true;
    }
    if (partial.endpointingMs !== undefined) {
      this.endpointing = partial.endpointingMs;
      changed = true;
    }
    if (partial.language !== undefined) {
      this.language = partial.language;
      this.protocol?.setLanguage(partial.language);
      changed = true;
    }
    if (changed) this.session?.reset();
  }

  forceFinalize(contextId?: string): void {
    const ctxId = contextId ?? this.currentContextId;
    if (!ctxId || !this.bus) return;
    this.bus.push(Route.Main, {
      kind: "stt.finalize",
      contextId: ctxId,
      timestampMs: Date.now(),
    });
  }

  async close(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) dispose();
    await this.session?.dispose();
    this.session = null;
    this.protocol = null;
    this.bus = null;
  }
}

function mapProviderWordTimings(
  alt: Record<string, unknown> | null,
): ReadonlyArray<{ word: string; startMs: number; endMs: number; confidence: number }> | undefined {
  if (!alt) return undefined;
  const words = alt["words"];
  if (!Array.isArray(words)) return undefined;
  const timings: Array<{ word: string; startMs: number; endMs: number; confidence: number }> = [];
  for (const entry of words) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const word = row["word"];
    const start = row["start"];
    const end = row["end"];
    const confidence = row["confidence"];
    if (typeof word !== "string" || typeof start !== "number" || typeof end !== "number") continue;
    timings.push({
      word,
      startMs: start * 1000,
      endMs: end * 1000,
      confidence: typeof confidence === "number" ? confidence : 0,
    });
  }
  return timings.length > 0 ? timings : undefined;
}

function providerAlternative(msg: Record<string, unknown>): Record<string, unknown> | null {
  const channel = msg["channel"];
  if (!channel || typeof channel !== "object") return null;
  const alternatives = (channel as { alternatives?: unknown }).alternatives;
  if (!Array.isArray(alternatives)) return null;
  const first = alternatives[0];
  return first && typeof first === "object" ? (first as Record<string, unknown>) : null;
}

function isDeepgramProviderError(msg: Record<string, unknown>): boolean {
  const type = typeof msg["type"] === "string" ? msg["type"].toLowerCase() : "";
  return type === "error" || typeof msg["err_code"] === "string" || typeof msg["err_msg"] === "string";
}

function deepgramProviderError(msg: Record<string, unknown>): Error {
  const code = firstString(msg["code"], msg["err_code"]);
  const description = firstString(msg["description"], msg["message"], msg["err_msg"], msg["details"]);
  const requestId = firstString(msg["request_id"]);
  const details = [
    code ? `code=${code}` : "",
    description,
    requestId ? `request_id=${requestId}` : "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return new Error(details ? `Deepgram STT provider error: ${details}` : "Deepgram STT provider error");
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return "";
}
