import { PipelineBusImpl, Route, type PipelineBus } from "./pipeline-bus.js";
import { assertAudioPayload } from "./audio-envelope.js";
import { MediaPlane, type AudioEncoding, type AudioFrameView, type AudioProcessor } from "./media-plane.js";
import { resolveMediaRoutePlan, sameAudioFormat, type MediaRoutePlan } from "./media-plan.js";
import { runInitChain, runFinalizeChain, type InitStep } from "./init-chain.js";
import type { VoicePlugin, PluginConfig, EndpointingOwner } from "./plugin-contract.js";
import { IdleTimeoutManager, type IdleTimeoutConfig } from "./idle-timeout.js";
import { ModeSwitcher } from "./mode-switcher.js";
import { createConversationEventStream, type ConversationEvent } from "./conversation-event.js";
import { isRecoverable } from "./error-handler.js";
import type {
  AudioFormat,
  VoicePacket,
  VoiceErrorPacket,
  UserAudioReceivedPacket,
  UserTextReceivedPacket,
  InterruptionDetectedPacket,
  DelegateQueryPacket,
  DelegateResultPacket,
  ConversationMetricPacket,
  AcousticSignalPacket,
  UsageStage,
  UsageRecordedPacket,
  LlmDeltaPacket,
  LlmResponseDonePacket,
  LlmToolCallPacket,
  LlmToolResultPacket,
  LlmClientMessagePacket,
  TextToSpeechAudioPacket,
  TextToSpeechEndPacket,
  TextToSpeechPlayoutProgressPacket,
  TextToSpeechWordTimestampsPacket,
  SpeechToTextAudioPacket,
  SttResultPacket,
  SttInterimPacket,
  SttPartialPacket,
  TurnChangePacket,
  UserTurnCommittedPacket,
  AssistantResponseStartedPacket,
  AssistantResponseCompletedPacket,
  AssistantResponseInterruptedPacket,
  VadAudioPacket,
  VadSpeechStartedPacket,
  VadSpeechActivityPacket,
  VadSpeechEndedPacket,
  EndOfSpeechPacket,
  InterimEndOfSpeechPacket,
  InjectMessagePacket,
  SttReconfigurePacket,
  DisconnectRequestedPacket,
  InitializationFailedPacket,
  StartIdleTimeoutPacket,
  StopIdleTimeoutPacket,
} from "./packets.js";
import {
  SessionState,
  InitStage,
  ErrorCategory,
} from "./packets.js";
import { LatencyFillerController } from "./latency-filler.js";
import { EchoSuppressor } from "./echo-suppressor.js";
import { PrimarySpeakerGate } from "./primary-speaker-gate.js";
import { appendVoiceText, normalizeForSpeech } from "./voice-text.js";
import { SpeakableText } from "./speakable-text.js";
import {
  HEARD_PREFIX_ESTIMATED_METRIC,
  HEARD_PREFIX_PRECISION_METRIC,
} from "./heard-assistant-prefix.js";
import { PlayoutLedger, type HeardPrefixVerdict } from "./playout-ledger.js";
import { CallerSound } from "./caller-sound.js";
import { TurnArbiter } from "./turn-arbiter.js";
import { InteractionCoordinator } from "./interaction-coordinator.js";
import { isLifecycleInteractionPolicy, type InteractionPolicy, type WordTiming } from "./interaction-policy.js";
import { g711ToPcm16Bytes, isG711 } from "./audio/g711.js";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "./audio/pcm.js";
import { closeStreamingResamplers, streamingResampler, type StreamingPcm16Resampler } from "./audio/resample.js";
import {
  createLoudnessState,
  normalizeLoudness,
  type LoudnessConfig,
} from "./audio/loudness.js";
import { DeferInteractionPolicy } from "./policies/defer.js";
import { RuleBasedInteractionPolicy } from "./policies/rule-based.js";
import * as make from "./packet-factories.js";
import { pluginStage, stageOrder, isAudioStage } from "./init-stage-order.js";
import {
  estimateAudioDurationMs,
  languageFromTranscripts,
  requireTtsAudioSampleRate,
  VoiceSessionWatchdogs,
} from "./voice-agent-session-util.js";
import { localizeTurn, noopMetricsExporter, type MetricsExporter, type ObservabilityLayer } from "./observability.js";
import { ObservabilityObserver } from "./observability-observer.js";
import { TimerScheduler, type Scheduler } from "./scheduler.js";
import { TurnSegmentation } from "./iu-segmentation.js";
import type { IncrementalUnitId } from "./incremental-unit.js";
import type { IuLedger } from "./iu-ledger.js";
import type { TranscriptMessage } from "./transcript-views.js";
import type { CallControl } from "./call-control.js";
import { CallLifeline } from "./call-lifeline.js";
import { turnLatencyParts, type TurnLatencyPart } from "./turn-latency-parts.js";
import { WaitingLines, type WaitingLinesConfig } from "./waiting-lines.js";

export interface VoiceAgentSessionConfig {
  plugins: Record<string, PluginConfig>;
  idleTimeout?: Partial<IdleTimeoutConfig>;
  busConfig?: {
    mainCapacity?: number;
    bgCapacity?: number;
    onQueueDelay?: (kind: string, delayMs: number) => void;
  };
  sttForceFinalizeTimeoutMs?: number;
  firstFragmentMinChars?: number;
  minInterruptionMs?: number;
  primarySpeakerBargeInEnabled?: boolean;
  latencyFillerEnabled?: boolean;
  vaqiMissedResponseMs?: number;
  ttsStallMs?: number;
  outboundLoudness?: LoudnessConfig;
  echoSuppression?: boolean;
  inboundProcessors?: readonly AudioProcessor[];
  outboundProcessors?: readonly AudioProcessor[];
  mediaPassthrough?: boolean;
  inputCadenceTimeoutMs?: number;
  errorFallbackText?: string;
  repeatRequestText?: string;
  errorGoodbyeText?: string;
  transferFailedText?: string;
  ttsFirstAudioMs?: number;
  delayCueAfterMs?: number;
  waitingLines?: WaitingLinesConfig;
  endpointingOwner?: "provider_stt" | "smart_turn" | "timer";
  fullDuplex?: boolean;
  emitsBackchannel?: boolean;
  interactionPolicy?: InteractionPolicy;
  interactionPolicyConfig?: Record<string, unknown>;
  readonly metricsExporter?: MetricsExporter;
  readonly scheduler?: Scheduler;
  readonly observability?: {
    readonly sessionId?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly region?: string;
    readonly layer?: ObservabilityLayer;
  };
}

export interface SessionStartBoundaries {
  readonly connectedAtMs?: number;
  readonly admissionStartedAtMs?: number;
  readonly admissionEndedAtMs?: number;
  readonly pluginInitStartedAtMs?: number;
  readonly readyAtMs: number;
}

export interface VoiceAgentSessionEvents {
  user_started_speaking: (event: { tsMs: number; turnId: string }) => void;
  user_stopped_speaking: (event: { tsMs: number; turnId: string }) => void;
  user_input_partial: (event: { tsMs: number; turnId: string; text: string; iuId: IncrementalUnitId }) => void;
  user_input_final: (event: { tsMs: number; turnId: string; text: string; confidence: number; iuId: IncrementalUnitId }) => void;
  agent_text_delta: (event: { tsMs: number; turnId: string; delta: string; iuId: IncrementalUnitId }) => void;
  agent_client_message: (event: { tsMs: number; turnId: string; payload: unknown }) => void;
  agent_tool_call: (event: { tsMs: number; turnId: string; id: string; name: string; args: Record<string, unknown> }) => void;
  agent_tool_result: (event: { tsMs: number; turnId: string; id: string; result: string; durationMs: number }) => void;
  delegate_query: (event: { tsMs: number; turnId: string; query: string; toolId?: string; toolName?: string }) => void;
  delegate_result: (event: {
    tsMs: number;
    turnId: string;
    query: string;
    answer: string;
    durationMs: number;
    grounded: boolean;
    toolId?: string;
    toolName?: string;
    control?: { name: string; payload: unknown };
    blocked?: { userFacingMessage: string; payload?: unknown };
  }) => void;
  tool_call_cue: (event: { tsMs: number; turnId: string; phase: "started" | "delayed" | "complete" | "failed"; toolId: string; toolName: string; afterMs?: number }) => void;
  session_start: (event: {
    tsMs: number;
    totalMs: number;
    transportMs?: number;
    admissionMs?: number;
    pluginInitMs?: number;
    unattributedMs: number;
  }) => void;
  turn_latency: (event: {
    tsMs: number;
    turnId: string;
    ttfaMs: number;
    anchor: "speech_end" | "eos";
    eouDelayMs?: number;
    llmTtftMs?: number;
    textAggregationMs?: number;
    ttsTtfbMs?: number;
    queuedMs?: number;
    unattributedMs: number;
    parts: readonly TurnLatencyPart[];
    llmCallCount?: number;
    llmPassTtftMs?: readonly number[];
    fillerUsed: boolean;
    backchannelUsed: boolean;
  }) => void;
  agent_first_audio: (event: { tsMs: number; turnId: string }) => void;
  agent_finished: (event: { tsMs: number; turnId: string; iuId: IncrementalUnitId } & Record<string, unknown>) => void;
  usage: (event: { tsMs: number; stages: readonly SessionStageUsage[] }) => void;
  error: (event: { tsMs: number; stage: string; category: string; message: string }) => void;
  closed: (event: { tsMs: number; reason: string; failed: boolean }) => void;
  state_changed: (event: { tsMs: number; from: SessionState; to: SessionState }) => void;
}

export interface SessionStageUsage {
  readonly stage: UsageStage;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly audioSeconds?: number;
  readonly characters?: number;
}

type EventHandler<T> = (event: T) => void;

const TTFA_PATH_KINDS = new Set(["stt.audio", "stt.result", "eos.turn_complete", "llm.delta", "tts.text", "tts.audio"]);

interface TtsTextBuffer {
  readonly unspoken: SpeakableText;
  emitted: string;
}

interface TurnTiming {
  speechEndedMs?: number;
  eosMs?: number;
  firstLlmDeltaMs?: number;
  firstTtsTextMs?: number;
  llmCallCount?: number;
  llmPassTtftMs?: number[];
  toolsStartedMs?: number;
  toolsMs?: number;
  toolNames?: Set<string>;
  fillerUsed?: boolean;
  backchannelUsed?: boolean;
}

interface MediaAdmission {
  audio: Uint8Array | null;
  sampleRateHz: number;
  encoding: AudioEncoding;
}

const USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "reasoningTokens",
  "audioSeconds",
  "characters",
] as const;

const DEFAULT_INBOUND_SAMPLE_RATE_HZ = 16_000;

const FALLBACK_CONTEXT_SUFFIX = ":error-fallback";
const SESSION_VAD_AUDIO_SUBSCRIBERS = 1;

function compandedOnly(formats: readonly AudioFormat[] = []): AudioFormat | null {
  if (formats.some((format) => format.encoding === "pcm_s16le")) return null;
  return formats.find((format) => isG711(format.encoding)) ?? null;
}

function lazyPcm16Samples(bytes: Uint8Array): () => Int16Array {
  let samples: Int16Array | undefined;
  return () => (samples ??= pcm16BytesToSamples(bytes));
}

function admittedPacket<T extends UserAudioReceivedPacket | TextToSpeechAudioPacket>(
  pkt: T,
  admission: MediaAdmission,
  pushedSampleRateHz: number,
): T | null {
  const { audio, sampleRateHz, encoding } = admission;
  if (audio === null) return null;
  if (audio === pkt.audio && sampleRateHz === pushedSampleRateHz) return pkt;
  return { ...pkt, audio, sampleRateHz, encoding };
}

const CALLER_WORDS_TIMER = "caller_words";
const HELD_WORDS_TIMER = "held_words";
const DEFAULT_MIN_INTERRUPTION_MS = 400;
const NEARLY_DONE_SPEAKING_MS = 1000;
const CALLER_SILENT_AFTER_REPLY_MS = 2000;
const LONGEST_NOISE_MS = 700;
const LATE_WORDS_AFTER_NOISE_LIMIT_MS = 700;
const LATE_WORDS_AFTER_SPEECH_LIMIT_MS = 2000;
const WORDLESS_SPEECH_LIMIT_MS = 4000;

function toolCueTimerKey(contextId: string, toolId: string): string {
  return `tool_cue:${contextId}:${toolId}`;
}

function interactionPlayoutTimerKey(contextId: string): string {
  return `interaction.playout:${contextId}`;
}

function turnLocalizationTimerKey(contextId: string): string {
  return `turn.localization:${contextId}`;
}

function isInfrastructureMetric(name: string): boolean {
  return /(?:^|\.)(?:vad|stt|tts|tool|input|pipeline)\.(?:error|malfunction|timeout|stall|cadence)|(?:^|\.)(?:stage|error)\./i.test(name);
}

function isConversationEvaluationMetric(name: string, value: string): boolean {
  if (!/(?:^|\.)(?:outcome|eval|evaluation|satisfaction|task_success|observer)(?:\.|$)/i.test(name)) {
    return false;
  }
  return !/^(?:0|false|none|success|successful|passed|pass|good|healthy|ok)$/i.test(value.trim());
}

function isConversationControlName(name: string): boolean {
  return /^(?:conversation-outcome|outcome|escalation|handoff|flow-transition|node-enter|node-exit|flow-enter|flow-end)$/.test(name);
}

export class VoiceAgentSession {
  readonly bus: PipelineBus;
  readonly media = new MediaPlane();
  readonly debugEvents: ReadableStream<ConversationEvent>;
  private readonly config: VoiceAgentSessionConfig;
  private _state: SessionState = SessionState.Uninitialized;
  private plugins: Map<string, VoicePlugin> = new Map();
  private initSteps: InitStep[] = [];
  private idleTimeout: IdleTimeoutManager;
  private modeSwitcher: ModeSwitcher;
  private debugPush: (event: ConversationEvent) => void;
  private readonly hasMediaConsumer: (kind: string) => boolean;
  private readonly subscriberCount: (kind: string) => number;
  private eventListeners = new Map<string, Set<EventHandler<unknown>>>();
  private currentTurnId = "";
  private busStartPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private readonly scheduler: Scheduler;
  private readonly playout: PlayoutLedger;
  private interruptedGenerationContextIds = new Set<string>();
  private generatingContextIds = new Set<string>();
  private respondingContextId: string | null = null;
  private heldForVoice: Array<{ readonly contextId: string; readonly send: () => void }> | null = null;
  private ttsTextBuffers = new Map<string, TtsTextBuffer>();
  private turnQueuedMs = new Map<string, number>();
  private currentLatencyContextId = "";
  private readonly echo: EchoSuppressor | null;
  private readonly primarySpeakerGate: PrimarySpeakerGate;
  private readonly ruleBasedPolicy!: RuleBasedInteractionPolicy;
  private readonly injectedInteractionPolicy: InteractionPolicy | null;
  private readonly activeInteractionPolicy: InteractionPolicy;
  private readonly interaction!: InteractionCoordinator;
  private readonly latencyFiller: LatencyFillerController;
  private firstLlmDeltaReceived = new Set<string>();
  private readonly policyObservesAudio: boolean;
  private readonly sttResamplers = new Map<string, StreamingPcm16Resampler>();
  private compandedSttFormat: AudioFormat | null = null;
  private pluginReadsTtsAudio = false;
  private mediaRoute: MediaRoutePlan | null = null;
  private inboundAdmission: MediaAdmission | null = null;
  private outboundAdmission: MediaAdmission | null = null;
  private readonly admittedPackets = new WeakSet<VoicePacket>();
  private readonly watchdogs!: VoiceSessionWatchdogs;
  private readonly observabilityObserver: ObservabilityObserver;
  private readonly metricsExporter: MetricsExporter;
  private readonly observabilityDims: {
    provider: string;
    model: string;
    region: string;
    layer?: ObservabilityLayer;
  };
  private turnUserStoppedAtMs = new Map<string, number>();
  private turnTimings = new Map<string, TurnTiming>();
  private pendingTurnLatency = new Map<string, number>();
  private sessionStartEmitted = false;
  private readonly usageByStage = new Map<UsageStage, SessionStageUsage>();
  private speakerEnrollmentContextId: string | null = null;
  private firstTtsAudioFired = new Set<string>();
  private readonly pendingInteractionPlayoutTimers = new Set<string>();
  private readonly errorFallbackText: string;
  private fallbackInjectedContexts = new Set<string>();
  private readonly delayCueAfterMs: number;
  private pendingToolCues = new Map<string, Map<string, string>>();
  private readonly endpointingOwner: "provider_stt" | "smart_turn" | "timer";
  private readonly firstFragmentMinChars: number;
  private userSpeaking = false;
  private unheardReplyContextId: string | null = null;
  private carriedOnContextId: string | null = null;
  private awaitingCallerWords = false;
  private readonly minInterruptionMs: number;
  private callerSoundStartedAtMs = 0;
  private readonly callerSound = new CallerSound();
  private heldWords: EndOfSpeechPacket[] = [];
  private heldReply: Array<TextToSpeechAudioPacket | TextToSpeechEndPacket> = [];
  private lastFinalizedContextId = "";
  private readonly sttPartialWordTimings = new Map<string, readonly WordTiming[]>();
  private readonly turnLocalizationStates = new Map<
    string,
    { infrastructureBreached: boolean; conversationFlagged: boolean }
  >();
  private readonly emittedTurnLocalizations = new Set<string>();
  private readonly segmentation: TurnSegmentation;
  private callControl: CallControl = {};
  private readonly lifeline: CallLifeline;
  private readonly waitingLines: WaitingLines | null;

  constructor(config: VoiceAgentSessionConfig) {
    const owner = config.endpointingOwner;
    if (owner !== undefined && owner !== "provider_stt" && owner !== "smart_turn" && owner !== "timer") {
      throw new Error(`Unsupported endpointingOwner: ${owner}`);
    }
    this.endpointingOwner = owner ?? "provider_stt";
    this.firstFragmentMinChars = config.firstFragmentMinChars ?? 25;
    this.config = config;
    this.scheduler = config.scheduler ?? new TimerScheduler();
    this.playout = new PlayoutLedger(this.scheduler);
    this.echo = config.echoSuppression === true ? new EchoSuppressor() : null;
    this.delayCueAfterMs = config.delayCueAfterMs ?? 2000;
    this.primarySpeakerGate = new PrimarySpeakerGate({
      enabled: config.primarySpeakerBargeInEnabled !== false,
      onDecision: (decision) => {
        this.emitAcousticSignal(decision.contextId, Date.now(), decision.signal, {
          accepted: decision.accepted,
          frameCount: decision.frameCount,
          primaryHits: decision.primaryHits,
          echoRejectedFrames: decision.echoRejectedFrames,
        });
      },
    });
    this.latencyFiller = new LatencyFillerController({
      enabled: config.latencyFillerEnabled === true,
    });
    this.errorFallbackText = config.errorFallbackText ?? "Sorry, I'm having trouble right now. Could you try again?";

    const [stream, push] = createConversationEventStream();
    this.debugEvents = stream;
    this.debugPush = push;

    const bus = new PipelineBusImpl({
      ...config.busConfig,
      onQueueDelay: (kind, delayMs) => {
        if (delayMs >= 2 && TTFA_PATH_KINDS.has(kind)) {
          const ctx = this.currentLatencyContextId;
          if (ctx) this.turnQueuedMs.set(ctx, (this.turnQueuedMs.get(ctx) ?? 0) + delayMs);
        }
        config.busConfig?.onQueueDelay?.(kind, delayMs);
      },
      interceptMedia: (packet) => this.admitMediaPacket(packet),
      onPacket: (route, packet) => {
        if (!this.debugEvents.locked) return;
        this.emitDebug("bus", "packet", {
          context_id: packet.contextId,
          route: Route[route] ?? String(route),
          kind: packet.kind,
        }, packet.timestampMs);
      },
      onBackgroundDrop: (dropped) => {
        this.emitDebug("pipeline", "background_dropped", { context_id: dropped.contextId, kind: dropped.kind });
      },
    });
    this.bus = bus;
    this.subscriberCount = (kind) => bus.subscriberCount(kind);
    this.hasMediaConsumer = (kind) =>
      bus.hasSubscribers(kind) || bus.allPackets.locked || this.debugEvents.locked;

    this.segmentation = new TurnSegmentation((a) => {
      const detail =
        a.kind === "terminal_op"
          ? `${a.op} on ${a.state} IU`
          : `${a.op} on unknown IU`;
      this.bus.push(Route.Background, {
        kind: "llm.error",
        contextId: a.id.contextId,
        timestampMs: Date.now(),
        component: "iu_ledger",
        category: ErrorCategory.InternalFault,
        cause: new Error(`iu_ledger anomaly: ${a.kind} ${detail}`),
        isRecoverable: true,
      });
    });

    this.minInterruptionMs = config.minInterruptionMs ?? DEFAULT_MIN_INTERRUPTION_MS;
    this.injectedInteractionPolicy = config.interactionPolicy ?? null;
    this.ruleBasedPolicy = new RuleBasedInteractionPolicy({
      bus: this.bus,
      primarySpeakerGate: this.primarySpeakerGate,
      ttsPlayout: this.playout.clock,
      minInterruptionMs: this.minInterruptionMs,
      scheduler: this.scheduler,
    });
    const coordinatorPolicy: InteractionPolicy = config.fullDuplex === true
      ? new DeferInteractionPolicy()
      : (this.injectedInteractionPolicy ?? this.ruleBasedPolicy);
    this.activeInteractionPolicy = coordinatorPolicy;
    this.policyObservesAudio = coordinatorPolicy.observesAudioFrames === true;
    coordinatorPolicy.setAcousticSignalSink?.((signal) => {
      this.emitAcousticSignal(signal.contextId, signal.timestampMs, signal.signal, signal.payload);
    });
    this.interaction = new InteractionCoordinator({
      bus: this.bus,
      policy: coordinatorPolicy,
      executor: this.ruleBasedPolicy.arbiter,
      scheduler: this.scheduler,
      caps: { emitsBackchannel: config.emitsBackchannel === true },
      isUserSpeaking: () => this.userSpeaking,
      isTtsActive: () => this.playout.clock.activeContexts().length > 0,
      onBackchannelEmitted: (contextId) => {
        this.timingFor(contextId).backchannelUsed = true;
      },
      endpointingOwner: this.endpointingOwner,
      wasForceFinalized: (contextId) => this.watchdogs.wasForceFinalized(contextId),
    });
    this.watchdogs = new VoiceSessionWatchdogs({
      bus: this.bus,
      plugins: this.plugins,
      ttsPlayout: this.playout.clock,
      sttForceFinalizeTimeoutMs: config.sttForceFinalizeTimeoutMs ?? 7000,
      vaqiMissedResponseMs: config.vaqiMissedResponseMs ?? 4000,
      ttsStallMs: config.ttsStallMs ?? 15000,
      inputCadenceTimeoutMs: config.inputCadenceTimeoutMs ?? 0,
      getSessionState: () => this._state,
      isGenerationInterrupted: (contextId) => this.interruptedGenerationContextIds.has(contextId),
      isGenerating: (contextId) => this.generatingContextIds.has(contextId),
      onWordsLeftUnfinished: () => this.lifeline.noteWordsLeftUnfinished(),
      onVaqiMissedResponseFired: (contextId) => {
        this.turnUserStoppedAtMs.delete(contextId);
      },
      scheduler: this.scheduler,
    });

    this.lifeline = new CallLifeline({
      bus: this.bus,
      scheduler: this.scheduler,
      playout: this.playout.clock,
      firstAudioLimitMs: () => (this.plugins.get("tts")?.watchesFirstAudio ? 0 : (config.ttsFirstAudioMs ?? 5000)),
      lines: {
        sorry: this.errorFallbackText,
        repeat: config.repeatRequestText ?? "Sorry, I didn't catch that. Could you say it again?",
        goodbye: config.errorGoodbyeText ?? "I'm sorry, something went wrong on our side.",
        transferFailed:
          config.transferFailedText ?? "Sorry, I couldn't connect you. Is there anything else I can help with?",
      },
      canHear: () => this.plugins.has("stt") && this.modeSwitcher.mode === "audio",
      canSpeak: () => this.plugins.has("tts") && this.modeSwitcher.mode === "audio",
      isGenerating: () => this.generatingContextIds.size > 0 || this.respondingContextId !== null,
      isCallerSpeaking: () => this.userSpeaking,
      callControl: () => this.callControl,
      restart: (stage) => this.restartStage(stage),
      onEnding: () => this.stopListening(),
      onSpeechLost: (contextId) => this.abandonReply(contextId),
      end: (reason) => void this.end(reason).catch(() => {}),
    });

    this.waitingLines = config.waitingLines
      ? new WaitingLines(config.waitingLines, {
          scheduler: this.scheduler,
          isCallerSpeaking: () => this.userSpeaking,
          speak: (contextId, text) => {
            this.speakAside(contextId, text);
            if (!this.generatingContextIds.has(contextId)) this.finishSpeech(contextId, text);
          },
          onError: (contextId, cause) => this.reportWaitingLineFault(contextId, cause),
        })
      : null;

    this.wireMediaPlane();

    const obs = config.observability;
    this.metricsExporter = config.metricsExporter ?? noopMetricsExporter;
    this.observabilityDims = {
      provider: obs?.provider ?? "unknown",
      model: obs?.model ?? "unknown",
      region: obs?.region ?? "unknown",
      layer: obs?.layer,
    };
    this.observabilityObserver = new ObservabilityObserver({
      bus: this.bus,
      exporter: this.metricsExporter,
      sessionId: obs?.sessionId ?? "",
      dims: this.observabilityDims,
      getContextId: () => this.currentContextId,
    });

    this.idleTimeout = new IdleTimeoutManager(this.bus, config.idleTimeout, this.scheduler);

    this.modeSwitcher = new ModeSwitcher(this.bus);
  }

  private get turnArbiter(): TurnArbiter {
    return this.ruleBasedPolicy.arbiter;
  }

  get state(): SessionState {
    return this._state;
  }

  get currentContextId(): string {
    return this.currentTurnId;
  }

  get iuLedger(): IuLedger {
    return this.segmentation.ledger;
  }

  speculativeTranscript(contextId?: string): readonly TranscriptMessage[] {
    return this.segmentation.speculativeTranscript(contextId);
  }

  committedTranscript(contextId?: string): readonly TranscriptMessage[] {
    return this.segmentation.committedTranscript(contextId);
  }

  registerPlugin(name: string, plugin: VoicePlugin): void {
    this.plugins.set(name, plugin);
  }

  attachCallControl(control: CallControl): () => void {
    this.callControl = control;
    return () => {
      if (this.callControl === control) this.callControl = {};
    };
  }

  async start(): Promise<void> {
    if (this._state !== SessionState.Uninitialized) {
      throw new Error(`Cannot start session in state ${this._state}`);
    }
    this._state = SessionState.Initializing;

    this.wireBusHandlers();
    this.interaction.initialize();
    const ttsAudioSubscribers = this.subscriberCount("tts.audio");

    this.busStartPromise = this.bus.start();

    this.buildInitChain();
    this.warnIfSpeculationHasNoTrigger();

    try {
      await runInitChain(this.bus, this.initSteps);
    } catch (err) {
      this._state = SessionState.Failed;
      throw err;
    }

    this.pluginReadsTtsAudio = this.subscriberCount("tts.audio") > ttsAudioSubscribers;
    this.compandedSttFormat = compandedOnly(this.plugins.get("stt")?.audioCapabilities?.supportedInputFormats);

    this._state = SessionState.Ready;
  }

  negotiateMediaRoute(transport: {
    readonly input: AudioFormat;
    readonly output: AudioFormat;
    readonly mixesOutbound?: boolean;
  }): MediaRoutePlan {
    const disabled = this.config.mediaPassthrough === false || this.policyObservesAudio;
    const reads = (kind: string): boolean => this.subscriberCount(kind) > 0 || this.bus.allPackets.locked;
    this.mediaRoute = resolveMediaRoutePlan({
      transportInput: transport.input,
      transportOutput: transport.output,
      sttCapabilities: this.plugins.get("stt")?.audioCapabilities,
      ttsCapabilities: this.plugins.get("tts")?.audioCapabilities,
      hasLocalPcm16InboundConsumer:
        disabled ||
        this.config.primarySpeakerBargeInEnabled === true ||
        !this.media.inboundProcessorsAccept(transport.input) ||
        this.subscriberCount("vad.audio") > SESSION_VAD_AUDIO_SUBSCRIBERS ||
        reads("eos.audio") ||
        reads("user.audio_received") ||
        reads("record.user_audio"),
      hasLocalPcm16OutboundConsumer:
        disabled ||
        transport.mixesOutbound === true ||
        !this.media.outboundProcessorsAccept(transport.output) ||
        this.pluginReadsTtsAudio ||
        reads("record.assistant_audio"),
    });
    return this.mediaRoute;
  }

  async prewarm(): Promise<void> {
    const entries = [...this.plugins.entries()];
    const results = await Promise.allSettled(
      entries.map(async ([, plugin]) => {
        await plugin.prewarm?.();
      }),
    );
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result?.status === "rejected") {
        const [name] = entries[i]!;
        this.bus.push(Route.Background, make.metric("", "prewarm.failed", name));
      }
    }
  }

  async close(): Promise<void> {
    if (this._state === SessionState.Closed) return;
    await this.end(this.lifeline.ending?.reason ?? "closed");
  }

  private async end(reason: string): Promise<void> {
    this.closePromise ??= this.closeOnce(reason);
    await this.closePromise;
  }

  private async closeOnce(reason: string): Promise<void> {
    this._state = SessionState.Finalizing;

    this.lifeline.dispose();
    this.waitingLines?.dispose();
    this.idleTimeout.dispose();
    this.interaction.dispose();
    this.watchdogs.dispose();
    this.stopAwaitingCallerWords();
    this.scheduler.cancel(HELD_WORDS_TIMER);
    this.observabilityObserver.dispose();
    for (const contextId of this.playout.clock.activeContexts()) this.commitHeardReply(contextId);
    this.playout.clearAll();
    for (const contextId of this.pendingInteractionPlayoutTimers) {
      this.scheduler.cancel(interactionPlayoutTimerKey(contextId));
    }
    this.pendingInteractionPlayoutTimers.clear();
    this.turnArbiter.clear();
    this.turnUserStoppedAtMs.clear();
    this.turnTimings.clear();
    for (const contextId of this.turnLocalizationStates.keys()) {
      this.scheduler.cancel(turnLocalizationTimerKey(contextId));
      this.emitTurnLocalization(contextId);
    }
    this.turnLocalizationStates.clear();
    this.emittedTurnLocalizations.clear();
    this.pendingTurnLatency.clear();
    this.firstTtsAudioFired.clear();
    this.fallbackInjectedContexts.clear();
    this.ttsTextBuffers.clear();
    this.interruptedGenerationContextIds.clear();
    this.firstLlmDeltaReceived.clear();
    this.sttPartialWordTimings.clear();
    for (const [contextId, pending] of this.pendingToolCues) {
      for (const toolId of pending.keys()) this.scheduler.cancel(toolCueTimerKey(contextId, toolId));
    }
    this.pendingToolCues.clear();

    await runFinalizeChain(this.initSteps);

    this.emitSessionUsage();

    this.bus.stop();
    await this.busStartPromise;
    this.closeMediaPlane();

    this.emitDebug("session", "disconnected", { reason: "close" });

    this._state = SessionState.Closed;
    this.emit("closed", { tsMs: Date.now(), reason, failed: this.lifeline.ending?.failed ?? false });
  }

  private async restartStage(stage: InitStage): Promise<void> {
    if (stage === InitStage.TTS) this.heldForVoice ??= [];
    for (const step of this.initSteps.filter((candidate) => candidate.stage === stage)) {
      await Promise.resolve(step.cleanup?.()).catch(() => undefined);
      if (this._state !== SessionState.Ready) return;
      await step.run();
      if (this._state !== SessionState.Ready) await step.cleanup?.();
    }
    if (stage === InitStage.TTS) this.releaseHeldForVoice();
  }

  private sendToVoice(contextId: string, send: () => void): void {
    if (this.heldForVoice) this.heldForVoice.push({ contextId, send });
    else send();
  }

  private releaseHeldForVoice(): void {
    const held = this.heldForVoice ?? [];
    this.heldForVoice = null;
    for (const { contextId, send } of held) if (!this.interruptedGenerationContextIds.has(contextId)) send();
  }

  private clearVoice(contextId: string, timestampMs: number): void {
    this.bus.push(Route.Critical, make.interruptTts(contextId, timestampMs));
    this.echo?.noteStopped(contextId, Date.now());
    this.lifeline.noteVoiceCleared(new Set(this.heldForVoice?.map((held) => held.contextId)));
  }

  private finishSpeech(contextId: string, spokenText: string): void {
    this.sendToVoice(contextId, () => {
      this.bus.push(Route.Main, make.ttsDone(contextId, Date.now(), spokenText));
      this.lifeline.noteReplyGenerated(contextId, spokenText);
    });
  }

  private stopListening(): void {
    this.waitingLines?.dispose();
    this.idleTimeout.stop(true);
    this.turnArbiter.clear();
    this.watchdogs.clearSttForceFinalize();
    if (this.awaitingCallerWords) this.releaseHeldReply();
  }

  async switchMode(mode: "text" | "audio"): Promise<void> {
    this.bus.push(Route.Main, make.modeSwitchRequested(this.currentTurnId, Date.now(), mode));
  }

  requestClientInterrupt(contextId: string): void {
    if (this.playout.clock.isActive(contextId)) {
      this.turnArbiter.commitClientInterrupt(contextId);
      return;
    }
    if (this.generatingContextIds.has(contextId)) {
      this.bus.push(Route.Critical, make.interruptDetected(contextId, Date.now(), "client"));
    }
  }

  on<K extends keyof VoiceAgentSessionEvents>(
    event: K,
    handler: VoiceAgentSessionEvents[K],
  ): void {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set());
    }
    this.eventListeners.get(event)!.add(handler as EventHandler<unknown>);
  }

  off<K extends keyof VoiceAgentSessionEvents>(
    event: K,
    handler: VoiceAgentSessionEvents[K],
  ): void {
    this.eventListeners.get(event)?.delete(handler as EventHandler<unknown>);
  }

  noteSessionStart(boundaries: SessionStartBoundaries): void {
    if (this.sessionStartEmitted) return;
    this.sessionStartEmitted = true;

    const { connectedAtMs, admissionStartedAtMs, admissionEndedAtMs, pluginInitStartedAtMs, readyAtMs } =
      boundaries;
    const anchorAtMs = connectedAtMs ?? admissionStartedAtMs ?? pluginInitStartedAtMs ?? readyAtMs;
    const totalMs = readyAtMs - anchorAtMs;
    const transportMs =
      connectedAtMs !== undefined && admissionStartedAtMs !== undefined
        ? admissionStartedAtMs - connectedAtMs
        : undefined;
    const admissionMs =
      admissionStartedAtMs !== undefined && admissionEndedAtMs !== undefined
        ? admissionEndedAtMs - admissionStartedAtMs
        : undefined;
    const pluginInitMs =
      pluginInitStartedAtMs !== undefined ? readyAtMs - pluginInitStartedAtMs : undefined;
    const attributedMs = [transportMs, admissionMs, pluginInitMs]
      .filter((value): value is number => value !== undefined)
      .reduce((sum, value) => sum + value, 0);
    const unattributedMs = totalMs - attributedMs;

    this.emit("session_start", {
      tsMs: readyAtMs,
      totalMs,
      ...(transportMs !== undefined ? { transportMs } : {}),
      ...(admissionMs !== undefined ? { admissionMs } : {}),
      ...(pluginInitMs !== undefined ? { pluginInitMs } : {}),
      unattributedMs,
    });
  }

  private emit<K extends keyof VoiceAgentSessionEvents>(
    event: K,
    payload: Parameters<VoiceAgentSessionEvents[K]>[0],
  ): void {
    const listeners = this.eventListeners.get(event);
    if (!listeners) return;
    for (const fn of listeners) {
      try {
        (fn as EventHandler<unknown>)(payload);
      } catch {}
    }
  }

  private wireMediaPlane(): void {
    if (this.echo) this.media.addInboundProcessor(this.echo);
    for (const proc of this.config.inboundProcessors ?? []) this.media.addInboundProcessor(proc);
    for (const proc of this.config.outboundProcessors ?? []) this.media.addOutboundProcessor(proc);
    if (this.config.outboundLoudness) {
      this.media.addOutboundProcessor(this.createLoudnessProcessor(this.config.outboundLoudness));
    }
    this.media.onInbound((frame) => this.handleInboundFrame(frame));
    this.media.onOutbound((frame) => this.handleOutboundFrame(frame));
  }

  private admitMediaPacket(pkt: VoicePacket): VoicePacket | null {
    if (pkt.kind === "user.audio_received") {
      return this.admittedPackets.delete(pkt) ? pkt : this.admitUserAudio(pkt as UserAudioReceivedPacket);
    }
    if (pkt.kind === "tts.audio" || pkt.kind === "tts.end") {
      const reply = pkt as TextToSpeechAudioPacket | TextToSpeechEndPacket;
      if (reply.kind === "tts.audio" && reply.audio.byteLength > 0) this.lifeline.noteSound(reply.contextId);
      if (this.admittedPackets.delete(pkt)) return pkt;
      if (reply.contextId === this.unheardReplyContextId) {
        if (this.awaitingCallerWords) {
          this.heldReply.push(reply);
          return null;
        }
        this.unheardReplyContextId = null;
      }
      return reply.kind === "tts.audio" ? this.admitTtsAudio(reply) : reply;
    }
    return pkt;
  }

  private admitUserAudio(pkt: UserAudioReceivedPacket): UserAudioReceivedPacket | null {
    const sampleRateHz = pkt.sampleRateHz ?? DEFAULT_INBOUND_SAMPLE_RATE_HZ;
    const encoding = pkt.encoding ?? "pcm_s16le";
    const admission: MediaAdmission = { audio: null, sampleRateHz, encoding };
    this.inboundAdmission = admission;
    try {
      this.media.pushInbound(pkt.audio, sampleRateHz, pkt.contextId, pkt.timestampMs, encoding);
    } finally {
      this.inboundAdmission = null;
    }
    return admittedPacket(pkt, admission, sampleRateHz);
  }

  private admitTtsAudio(pkt: TextToSpeechAudioPacket): TextToSpeechAudioPacket | null {
    const sampleRateHz = requireTtsAudioSampleRate(pkt.sampleRateHz);
    const spoken = pkt.encoding ?? "pcm_s16le";
    const keeps = !isG711(spoken) || this.passesOutbound(spoken, sampleRateHz);
    const encoding = keeps ? spoken : "pcm_s16le";
    const admission: MediaAdmission = { audio: null, sampleRateHz, encoding };
    this.outboundAdmission = admission;
    try {
      const audio = keeps ? pkt.audio : g711ToPcm16Bytes(pkt.audio, spoken);
      this.media.pushOutbound(audio, sampleRateHz, pkt.contextId, pkt.timestampMs, encoding);
    } finally {
      this.outboundAdmission = null;
    }
    return admittedPacket(pkt, admission, sampleRateHz);
  }

  private handleInboundFrame(frame: Readonly<AudioFrameView>): void {
    const admission = this.inboundAdmission;
    this.inboundAdmission = null;
    if (frame.encoding !== "pcm_s16le" && !this.passesInbound(frame.encoding, frame.sampleRateHz)) {
      throw new Error(`Session input audio must be pcm_s16le, got ${frame.encoding}`);
    }
    this.handleUserAudio(frame);
    this.forwardFrame("user.audio_received", frame, admission);
  }

  private passesInbound(encoding: AudioEncoding, sampleRateHz: number): boolean {
    const route = this.mediaRoute;
    return route?.inboundPassthrough === true && sameAudioFormat(route.inboundFormat, { encoding, sampleRateHz, channels: 1 });
  }

  private passesOutbound(encoding: AudioEncoding, sampleRateHz: number): boolean {
    const route = this.mediaRoute;
    return route?.outboundPassthrough === true && sameAudioFormat(route.outboundFormat, { encoding, sampleRateHz, channels: 1 });
  }

  private handleOutboundFrame(frame: Readonly<AudioFrameView>): void {
    const admission = this.outboundAdmission;
    this.outboundAdmission = null;
    if (frame.encoding !== "pcm_s16le" && !this.passesOutbound(frame.encoding, frame.sampleRateHz)) {
      throw new Error(`Session assistant audio must be pcm_s16le, got ${frame.encoding}`);
    }
    if (this.interruptedGenerationContextIds.has(frame.contextId)) {
      this.bus.push(
        Route.Background,
        make.metric(frame.contextId, "tts.audio_ignored_after_interrupt", String(frame.bytes.byteLength)),
      );
      return;
    }
    this.handleTtsAudio(frame);
    this.forwardFrame("tts.audio", frame, admission);
  }

  private forwardFrame(
    kind: "user.audio_received" | "tts.audio",
    { bytes: audio, sampleRateHz, encoding, contextId, timestampMs }: Readonly<AudioFrameView>,
    admission: MediaAdmission | null,
  ): void {
    if (admission) {
      Object.assign(admission, { audio, sampleRateHz, encoding });
      return;
    }
    if (!this.hasMediaConsumer(kind)) return;
    const pkt: UserAudioReceivedPacket | TextToSpeechAudioPacket = { kind, contextId, timestampMs, audio, sampleRateHz, encoding };
    this.admittedPackets.add(pkt);
    this.bus.push(Route.Media, pkt);
  }

  private createLoudnessProcessor(config: LoudnessConfig): AudioProcessor {
    const state = createLoudnessState();
    return {
      name: "loudness",
      process: (frame) => {
        if (frame.bytes.byteLength % 2 !== 0 || this.interruptedGenerationContextIds.has(frame.contextId)) return frame;
        frame.bytes = pcm16SamplesToBytes(normalizeLoudness(pcm16BytesToSamples(frame.bytes), state, config));
        return frame;
      },
    };
  }

  private closeMediaPlane(): void {
    closeStreamingResamplers(this.sttResamplers);
    try {
      this.media.close();
    } catch (err) {
      this.emit("error", {
        tsMs: Date.now(),
        stage: "media",
        category: ErrorCategory.InternalFault,
        message: err instanceof AggregateError ? err.errors.map(String).join("; ") : String(err),
      });
    }
  }

  private wireBusHandlers(): void {
    this.bus.on("user.text_received", this.handleUserText.bind(this));

    this.bus.on("stt.audio", this.handleSttAudio.bind(this));
    this.bus.on("stt.interim", this.handleSttInterim.bind(this));
    this.bus.on("stt.partial", this.handleSttPartial.bind(this));
    this.bus.on("stt.result", this.handleSttResult.bind(this));

    this.bus.on("vad.speech_started", this.handleVadSpeechStarted.bind(this));
    this.bus.on("vad.speech_activity", this.handleVadSpeechActivity.bind(this));
    this.bus.on("vad.speech_ended", this.handleVadSpeechEnded.bind(this));
    this.bus.on("vad.audio", this.handleVadAudioForSpeakerGate.bind(this));

    this.bus.on("turn.change", (pkt: TurnChangePacket) => {
      this.lastFinalizedContextId = "";
      if (pkt.previousContextId) {
        this.watchdogs.clearSttForceFinalizeIfContext(pkt.previousContextId);
        this.sttPartialWordTimings.delete(pkt.previousContextId);
        this.carryTurnTimingAcrossContextChange(pkt.previousContextId, pkt.contextId);
      }
      this.flushPendingTurnLatency(pkt.contextId);
    });
    this.bus.on("eos.turn_complete", this.handleTurnComplete.bind(this));
    this.bus.on("eos.interim", this.handleEosInterim.bind(this));

    this.bus.on("user.turn_committed", this.handleUserTurnCommitted.bind(this));
    this.bus.on("assistant.response_started", this.handleAssistantResponseStarted.bind(this));
    this.bus.on("assistant.response_completed", this.handleAssistantResponseCompleted.bind(this));
    this.bus.on("assistant.response_interrupted", this.handleAssistantResponseInterrupted.bind(this));

    this.bus.on("llm.delta", this.handleLlmDelta.bind(this));
    this.bus.on("llm.client_message", this.handleLlmClientMessage.bind(this));
    this.bus.on("llm.done", this.handleLlmDone.bind(this));
    this.bus.on("llm.tool_call", this.handleLlmToolCall.bind(this));
    this.bus.on("llm.tool_result", this.handleLlmToolResult.bind(this));
    this.bus.on("metric.conversation", this.handleConversationMetric.bind(this));
    this.bus.on("usage.recorded", (pkt) => this.handleUsageRecorded(pkt as UsageRecordedPacket));

    this.bus.on("delegate.query", this.handleDelegateQuery.bind(this));
    this.bus.on("delegate.result", this.handleDelegateResult.bind(this));

    this.bus.on("tts.end", this.handleTtsEnd.bind(this));
    this.bus.on("tts.playout_progress", this.handleTtsPlayoutProgress.bind(this));
    this.bus.on("tts.word_timestamps", this.handleTtsWordTimestamps.bind(this));

    this.bus.on("interrupt.detected", this.handleInterruptDetected.bind(this));
    this.bus.on("interrupt.detected", () => this.media.resetOutbound());

    this.bus.on("stt.error", this.handleComponentError.bind(this));
    this.bus.on("tts.error", this.handleComponentError.bind(this));
    this.bus.on("vad.error", this.handleComponentError.bind(this));
    this.bus.on("llm.error", this.handleComponentError.bind(this));
    this.bus.on("pipeline.error", this.handleComponentError.bind(this));

    this.bus.on("init.failed", this.handleInitFailed.bind(this));

    this.bus.on<StartIdleTimeoutPacket>("behavior.idle_timeout_start", (pkt) => {
      if (this.lifeline.isEnding) return;
      this.idleTimeout.handleStart(pkt);
      const playoutEndMs = this.playout.clock.playoutEnd(pkt.contextId) ?? 0;
      if (playoutEndMs > Date.now()) this.idleTimeout.extend(playoutEndMs - Date.now());
    });
    this.bus.on<StopIdleTimeoutPacket>("behavior.idle_timeout_stop", (pkt) => {
      this.idleTimeout.handleStop(pkt);
    });

    this.bus.on("inject.message", this.handleInjectMessage.bind(this));

    this.bus.on("stt.reconfigure", this.handleSttReconfigure.bind(this));

    this.bus.on("session.disconnect", this.handleDisconnect.bind(this));
    this.bus.on("call.transfer", (pkt) => this.lifeline.requestTransfer(pkt));
    this.bus.on("session.announcement", (pkt) => this.lifeline.handleAnnouncement(pkt));

    this.bus.on("mode.switch_requested", (pkt) => this.modeSwitcher.handleSwitchRequested(pkt), {
      concurrent: true,
    });

    this.observabilityObserver.wire();
  }

  private handleUserAudio(frame: Readonly<AudioFrameView>): void {
    if (frame.encoding === "pcm_s16le") this.shareUserPcm16(frame);
    else if (!this.lifeline.isEnding) this.bus.push(Route.Media, make.sttAudio(frame.contextId, frame.timestampMs, frame.bytes, frame.encoding));

    if (this.debugEvents.locked) {
      this.emitDebug("input", "audio_received", {
        context_id: frame.contextId, bytes: String(frame.bytes.length),
      }, frame.timestampMs);
    }

    this.watchdogs.scheduleInputCadenceWatchdog(frame.contextId);
  }

  private shareUserPcm16(frame: Readonly<AudioFrameView>): void {
    if (this.shouldEnrollPrimarySpeaker(frame.contextId)) {
      this.primarySpeakerGate.enrollUserTurnChunk(frame.bytes);
    }
    if (this.hasMediaConsumer("record.user_audio")) {
      this.bus.push(Route.Media, make.recordUserAudio(frame.contextId, frame.timestampMs, frame.bytes));
    }
    if (this.lifeline.isEnding) return;
    this.bus.push(
      Route.Media,
      make.vadAudio(frame.contextId, frame.timestampMs, frame.bytes),
      this.sttAudioFrom(frame),
    );
    if (this.endpointingOwner !== "provider_stt" && this.hasMediaConsumer("eos.audio")) {
      this.bus.push(Route.Media, make.eosAudio(frame.contextId, frame.timestampMs, frame.bytes));
    }

    this.observeAudioFrame(frame);
  }

  private sttAudioFrom(frame: Readonly<AudioFrameView>): SpeechToTextAudioPacket {
    const { contextId, timestampMs, bytes, sampleRateHz } = frame;
    const target = this.compandedSttFormat;
    if (!target) return make.sttAudio(contextId, timestampMs, bytes);
    const resampler = streamingResampler(this.sttResamplers, sampleRateHz, target.sampleRateHz);
    const audio = target.encoding === "mulaw" ? resampler.toMuLaw(bytes) : resampler.toALaw(bytes);
    return make.sttAudio(contextId, timestampMs, audio, target.encoding);
  }

  private observeAudioFrame(frame: Readonly<AudioFrameView>): void {
    if (!this.policyObservesAudio) return;
    if (frame.bytes.byteLength < 2 || frame.bytes.byteLength % 2 !== 0) return;
    const samples = lazyPcm16Samples(frame.bytes);
    this.interaction.observe({
      kind: "audio_frame",
      contextId: frame.contextId,
      timestampMs: frame.timestampMs,
      get audio() {
        return samples();
      },
      sampleRateHz: frame.sampleRateHz,
    });
  }

  private handleSttAudio(pkt: SpeechToTextAudioPacket): void {
    this.watchdogs.scheduleSttForceFinalize(pkt.contextId);
  }

  private handleUserText(pkt: UserTextReceivedPacket): void {
    this.bus.push(
      Route.Main,
      make.eosTurnComplete(pkt.contextId, pkt.timestampMs, pkt.text, [], {
        owner: "text",
        reason: "typed",
      }),
    );
  }

  private noteCallerWords(text: string): void {
    if (!text.trim()) return;
    this.idleTimeout.noteCallerWords();
    this.lifeline.noteCallerWords();
  }

  private watchForTurnEnd(contextId: string, text: string): void {
    if (this.endpointingOwner === "provider_stt" && text.trim()) this.watchdogs.noteUnfinishedWords(contextId);
  }

  private handleSttPartial(pkt: SttPartialPacket): void {
    this.noteCallerWords(pkt.text);
    if (pkt.wordTimings) {
      this.sttPartialWordTimings.set(pkt.contextId, pkt.wordTimings);
    }
    this.segmentation.onSttPartial(pkt.contextId);
  }

  private handleSttInterim(pkt: SttInterimPacket): void {
    this.noteCallerWords(pkt.text);
    this.watchForTurnEnd(pkt.contextId, pkt.text);
    if (!this.lifeline.isEnding) {
      this.withdrawReplyIfCallerCarriedOn(pkt.contextId, pkt.text, pkt.timestampMs);
      this.observeSttForBargeIn(pkt.contextId, pkt.timestampMs, pkt.text, "stt_partial");
    }
    this.segmentation.onSttPartial(pkt.contextId);
    this.currentTurnId = pkt.contextId;
    this.segmentation.recordUserTranscript(pkt.contextId, pkt.text);
    this.emit("user_input_partial", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      text: pkt.text,
      iuId: this.segmentation.userIuId(pkt.contextId),
    });
    this.emitDebug("stt", "interim", { context_id: pkt.contextId, text: pkt.text }, pkt.timestampMs);
  }

  private handleSttResult(pkt: SttResultPacket): void {
    const { contextId, timestampMs, text, confidence } = pkt;
    this.noteCallerWords(text);
    if (pkt.isTurnFinal === true) this.watchdogs.clearSttForceFinalizeIfContext(contextId);
    else this.watchForTurnEnd(contextId, text);
    if (!this.lifeline.isEnding) {
      this.withdrawReplyIfCallerCarriedOn(contextId, text, timestampMs);
      this.observeSttForBargeIn(contextId, timestampMs, text, "stt_final", confidence);
    }
    this.recordUserSegment(contextId, timestampMs, text, confidence);
    this.emitDebug("stt", "final", { context_id: contextId, text, confidence: String(confidence) }, timestampMs);
  }

  private recordUserSegment(contextId: string, tsMs: number, text: string, confidence: number): void {
    this.segmentation.onSttPartial(contextId);
    this.segmentation.onSttResult(contextId);
    this.segmentation.recordUserTranscript(contextId, text);
    this.emitFinalUserText(contextId, tsMs, text, confidence);
  }

  private recordUserTurn(contextId: string, tsMs: number, text: string): void {
    this.segmentation.onSttPartial(contextId);
    this.segmentation.onSttResult(contextId);
    this.segmentation.completeUserTurn(contextId, text);
    this.emitFinalUserText(contextId, tsMs, text, 1.0);
  }

  private emitFinalUserText(contextId: string, tsMs: number, text: string, confidence: number): void {
    this.currentTurnId = contextId;
    this.emit("user_input_final", {
      tsMs,
      turnId: contextId,
      text: this.segmentation.userTranscript(contextId) || text,
      confidence,
      iuId: this.segmentation.userIuId(contextId),
    });
  }

  private handleVadAudioForSpeakerGate(pkt: VadAudioPacket): void {
    if (this.interaction.observeBargeInAudio(pkt)) return;

    if (this.shouldEnrollPrimarySpeaker(pkt.contextId)) {
      this.primarySpeakerGate.enrollUserTurnChunk(pkt.audio);
    }
  }

  private shouldEnrollPrimarySpeaker(contextId: string): boolean {
    return (
      !this.latestActiveTtsContextId() &&
      this.speakerEnrollmentContextId === contextId
    );
  }

  private observeSttForBargeIn(
    contextId: string,
    timestampMs: number,
    text: string,
    kind: "stt_partial" | "stt_final",
    confidence?: number,
  ): void {
    const interruptedContextId =
      this.endpointingOwner === "provider_stt" && text.trim() && !this.callerSound.isMeasured(contextId)
        ? this.latestActiveTtsContextId() ?? undefined
        : undefined;
    const wordTimings = this.sttPartialWordTimings.get(contextId);
    const evidence = { contextId, timestampMs, text, interruptedContextId, ...(wordTimings ? { wordTimings } : {}) };
    this.interaction.observe(kind === "stt_partial" ? { kind, ...evidence } : { kind, ...evidence, confidence });
  }

  private handleVadSpeechStarted(pkt: VadSpeechStartedPacket): void {
    if (this.lifeline.isEnding) return;
    this.segmentation.beginTurn(pkt.contextId);
    this.lastFinalizedContextId = "";
    this.userSpeaking = true;
    this.lifeline.noteCallerStarted(pkt.timestampMs);
    this.forgetEarlierSpeechEnd(pkt.contextId);

    if (this.latencyFiller.isFillerOnly(this.currentTurnId)) {
      this.cancelLatencyFillerTurn(this.currentTurnId, pkt.timestampMs);
    }

    this.emit("user_started_speaking", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
    });
    this.emitDebug("vad", "speech_started", {
      context_id: pkt.contextId,
      confidence: String(pkt.confidence),
    }, pkt.timestampMs);

    this.callerSound.start(pkt.contextId, pkt.timestampMs);
    const interruptedContextId = this.latestActiveTtsContextId();
    if (!interruptedContextId) {
      this.carriedOnContextId = pkt.contextId;
      this.callerSoundStartedAtMs = pkt.timestampMs;
      if (this.unheardReplyContextId) this.awaitCallerWords(WORDLESS_SPEECH_LIMIT_MS);
      this.speakerEnrollmentContextId = pkt.contextId;
    }

    this.interaction.observe({
      kind: "vad_speech_started",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
      confidence: pkt.confidence,
      ...(interruptedContextId ? { interruptedContextId } : {}),
    });
  }

  private forgetEarlierSpeechEnd(contextId: string): void {
    const timing = this.turnTimings.get(contextId);
    if (!timing || timing.eosMs !== undefined) return;
    timing.speechEndedMs = undefined;
    this.turnUserStoppedAtMs.delete(contextId);
  }

  private speaksRepliesByRule(): boolean {
    return (
      this.plugins.has("tts") &&
      this.modeSwitcher.mode === "audio" &&
      this.activeInteractionPolicy === this.ruleBasedPolicy
    );
  }

  private withdrawReplyIfCallerCarriedOn(contextId: string, text: string, timestampMs: number): void {
    const reply = this.unheardReplyContextId;
    if (!reply || contextId === reply || contextId !== this.carriedOnContextId) return;
    if (!text.trim()) return;
    this.cancelStaleGeneration(reply, timestampMs);
  }

  private awaitCallerWords(limitMs: number): void {
    this.awaitingCallerWords = true;
    this.scheduler.schedule(CALLER_WORDS_TIMER, limitMs, () => this.releaseHeldReply());
  }

  private stopAwaitingCallerWords(): void {
    this.awaitingCallerWords = false;
    this.scheduler.cancel(CALLER_WORDS_TIMER);
  }

  private releaseHeldReply(): void {
    this.stopAwaitingCallerWords();
    for (const pkt of this.heldReply.splice(0)) {
      this.bus.push(pkt.kind === "tts.audio" ? Route.Media : Route.Main, { ...pkt, timestampMs: Date.now() });
    }
  }

  private handleVadSpeechActivity(pkt: VadSpeechActivityPacket): void {
    this.callerSound.hear(pkt.contextId, pkt.timestampMs);
    this.interaction.observe({
      kind: "vad_speech_activity",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
      soundMs: this.callerSound.lengthMs(pkt.contextId),
    });
  }

  private handleVadSpeechEnded(pkt: VadSpeechEndedPacket): void {
    this.userSpeaking = false;
    this.callerSound.stop(pkt.contextId, pkt.timestampMs);
    this.lifeline.noteCallerStopped(pkt.timestampMs);
    this.waitingLines?.noteSoundUntil(pkt.timestampMs);
    if (this.awaitingCallerWords) {
      const isSpeech = pkt.timestampMs - this.callerSoundStartedAtMs >= LONGEST_NOISE_MS;
      this.awaitCallerWords(isSpeech ? LATE_WORDS_AFTER_SPEECH_LIMIT_MS : LATE_WORDS_AFTER_NOISE_LIMIT_MS);
    }
    this.emit("user_stopped_speaking", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
    });
    this.emitDebug("vad", "speech_ended", { context_id: pkt.contextId }, pkt.timestampMs);

    if (this.speakerEnrollmentContextId === pkt.contextId) {
      this.speakerEnrollmentContextId = null;
    }

    this.interaction.observe({
      kind: "vad_speech_ended",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
      soundMs: this.callerSound.lengthMs(pkt.contextId),
      hasActiveTts: Boolean(this.latestActiveTtsContextId()),
    });

    this.turnUserStoppedAtMs.set(pkt.contextId, pkt.timestampMs);
    this.timingFor(pkt.contextId).speechEndedMs = pkt.timestampMs;
    this.flushPendingTurnLatency(pkt.contextId);
    this.watchdogs.startVaqiMissedResponseTimer(pkt.contextId, pkt.timestampMs);
  }

  private carryTurnTimingAcrossContextChange(previousContextId: string, contextId: string): void {
    if (this.generatingContextIds.has(previousContextId)) return;
    const previous = this.turnTimings.get(previousContextId);
    if (!previous) return;
    this.turnTimings.delete(previousContextId);
    const current = this.turnTimings.get(contextId);
    this.currentLatencyContextId = contextId;
    this.turnTimings.set(contextId, { ...previous, ...current });
    const pending = this.pendingTurnLatency.get(previousContextId);
    if (pending !== undefined) {
      this.pendingTurnLatency.delete(previousContextId);
      this.pendingTurnLatency.set(contextId, pending);
    }
  }

  private timingFor(contextId: string): TurnTiming {
    let timing = this.turnTimings.get(contextId);
    if (!timing) {
      timing = {};
      this.turnTimings.set(contextId, timing);
    }
    return timing;
  }

  private flushPendingTurnLatency(contextId: string): void {
    const firstAudioMs = this.pendingTurnLatency.get(contextId);
    if (firstAudioMs === undefined) return;
    this.pendingTurnLatency.delete(contextId);
    this.emitTurnLatency(contextId, firstAudioMs);
  }

  private emitTurnLatency(contextId: string, firstAudioMs: number): void {
    const timing = this.timingFor(contextId);
    this.turnTimings.delete(contextId);
    const anchorMs = timing.speechEndedMs ?? timing.eosMs;
    if (anchorMs === undefined) return;
    const anchor = timing.speechEndedMs !== undefined ? "speech_end" : "eos";
    const eouDelayMs =
      timing.speechEndedMs !== undefined &&
      timing.eosMs !== undefined &&
      timing.eosMs <= firstAudioMs
        ? timing.eosMs - timing.speechEndedMs
        : undefined;
    const llmAnchorMs = timing.eosMs ?? timing.speechEndedMs;
    const llmTtftMs =
      llmAnchorMs !== undefined && timing.firstLlmDeltaMs !== undefined
        ? timing.firstLlmDeltaMs - llmAnchorMs
        : undefined;
    const textAggregationMs =
      timing.firstLlmDeltaMs !== undefined && timing.firstTtsTextMs !== undefined
        ? timing.firstTtsTextMs - timing.firstLlmDeltaMs
        : undefined;
    const ttsTtfbMs =
      timing.firstTtsTextMs !== undefined
        ? firstAudioMs - timing.firstTtsTextMs
        : undefined;
    const attributedMs = [eouDelayMs, llmTtftMs, textAggregationMs, ttsTtfbMs]
      .filter((value): value is number => value !== undefined)
      .reduce((sum, value) => sum + value, 0);
    const ttfaMs = firstAudioMs - anchorMs;
    const queuedMs = this.turnQueuedMs.get(contextId);
    this.turnQueuedMs.delete(contextId);
    const unattributedMs = ttfaMs - attributedMs;
    if (unattributedMs >= 500) this.markInfrastructureBreach(contextId);
    const fillerUsed = timing.fillerUsed === true;
    const backchannelUsed = timing.backchannelUsed === true;
    this.emit("turn_latency", {
      tsMs: firstAudioMs,
      turnId: contextId,
      ttfaMs,
      anchor,
      ...(queuedMs !== undefined && queuedMs > 0 ? { queuedMs } : {}),
      ...(eouDelayMs !== undefined ? { eouDelayMs } : {}),
      ...(llmTtftMs !== undefined ? { llmTtftMs } : {}),
      ...(textAggregationMs !== undefined ? { textAggregationMs } : {}),
      ...(ttsTtfbMs !== undefined ? { ttsTtfbMs } : {}),
      unattributedMs,
      parts: turnLatencyParts({
        startMs: anchorMs,
        firstAudioMs,
        endOfTurnOwner: this.endpointingOwner,
        endOfTurnMs: timing.eosMs,
        firstReplyTextMs: timing.firstLlmDeltaMs,
        firstSentenceMs: timing.firstTtsTextMs,
        toolsMs: timing.toolsMs,
        toolNames: timing.toolNames,
      }),
      ...(timing.llmCallCount !== undefined ? { llmCallCount: timing.llmCallCount } : {}),
      ...(timing.llmPassTtftMs !== undefined ? { llmPassTtftMs: [...timing.llmPassTtftMs] } : {}),
      fillerUsed,
      backchannelUsed,
    });

    const tags = {
      ...this.observabilityDims,
      layer: "infrastructure" as const,
      cancelled: this.interruptedGenerationContextIds.has(contextId) ? "true" : "false",
      anchor,
      filler_used: String(fillerUsed),
      backchannel_used: String(backchannelUsed),
    };
    const histograms: Array<readonly [string, number | undefined]> = [
      ["turn.ttfa_ms", ttfaMs],
      ["turn.eou_delay_ms", eouDelayMs],
      ["turn.llm_ttft_ms", llmTtftMs],
      ["turn.text_aggregation_ms", textAggregationMs],
      ["turn.tts_ttfb_ms", ttsTtfbMs],
      ["turn.unattributed_ms", unattributedMs],
    ];
    for (const [name, valueMs] of histograms) {
      if (valueMs !== undefined) this.metricsExporter.observeHistogram(name, valueMs, tags);
    }
  }

  private handleTurnComplete(pkt: EndOfSpeechPacket): void {
    this.watchdogs.clearSttForceFinalizeIfContext(pkt.contextId);
    if (this.endpointingOwner === "provider_stt") this.userSpeaking = false;
    if (this.lifeline.isEnding) {
      this.bus.push(Route.Background, make.metric(pkt.contextId, "turn.ignored_after_goodbye", "1"));
      return;
    }
    this.noteCallerWords(pkt.text);
    this.lifeline.noteTurnEnd();
    if (this.lastFinalizedContextId === pkt.contextId) {
      this.bus.push(Route.Background, make.metric(pkt.contextId, "eos.duplicate_dropped", "1"));
      return;
    }

    const saidWhileListening = this.wasSaidWhileListening(pkt.contextId);
    this.callerSound.endTurn();
    if (saidWhileListening) {
      this.lastFinalizedContextId = pkt.contextId;
      this.heldWords.push(pkt);
      this.interaction.reset(pkt.contextId);
      this.segmentation.withdrawUserTurn(pkt.contextId);
      this.bus.push(Route.Background, make.metric(pkt.contextId, "turn.held_while_agent_speaks", pkt.text));
      this.emitAcousticSignal(pkt.contextId, pkt.timestampMs, "backchannel", { text: pkt.text });
      return;
    }
    this.takeTurn(pkt);
  }

  private wasSaidWhileListening(contextId: string): boolean {
    if (!this.callerSound.isMeasured(contextId) || this.callerSound.lengthMs(contextId) >= this.minInterruptionMs) return false;
    const { clock } = this.playout;
    const now = Date.now();
    return clock.activeContexts().some((replyId) => clock.remainingMs(replyId, now) >= NEARLY_DONE_SPEAKING_MS);
  }

  private noteAgentQuiet(): void {
    this.lifeline.checkSilence();
    if (this.heldWords.length > 0) this.takeHeldWordsAfterSilence();
  }

  private takeHeldWordsAfterSilence(): void {
    this.scheduler.schedule(HELD_WORDS_TIMER, CALLER_SILENT_AFTER_REPLY_MS, () => {
      if (this.userSpeaking) return this.takeHeldWordsAfterSilence();
      if (this.lifeline.isEnding || this.latestActiveTtsContextId()) return;
      const lastWords = this.heldWords.pop();
      if (lastWords) this.takeTurn(lastWords);
    });
  }

  private withHeldWords(pkt: EndOfSpeechPacket): EndOfSpeechPacket {
    this.scheduler.cancel(HELD_WORDS_TIMER);
    const said = [...this.heldWords.splice(0), pkt];
    if (said.length === 1) return pkt;
    return { ...pkt, text: said.map(({ text }) => text).join(" "), transcripts: said.flatMap(({ transcripts }) => transcripts) };
  }

  private takeTurn(latest: EndOfSpeechPacket): void {
    const pkt = this.withHeldWords(latest);
    if (this.emittedTurnLocalizations.has(pkt.contextId)) {
      this.emittedTurnLocalizations.delete(pkt.contextId);
      this.turnLocalizationStates.delete(pkt.contextId);
    }
    this.lastFinalizedContextId = pkt.contextId;
    if (this.unheardReplyContextId) this.cancelStaleGeneration(this.unheardReplyContextId, pkt.timestampMs);
    this.unheardReplyContextId = this.speaksRepliesByRule() ? pkt.contextId : null;
    this.carriedOnContextId = null;
    this.interaction.reset(pkt.contextId);
    this.watchdogs.clearForceFinalized(pkt.contextId);

    this.firstTtsAudioFired.delete(pkt.contextId);
    this.pendingTurnLatency.delete(pkt.contextId);
    this.interruptedGenerationContextIds.delete(pkt.contextId);
    this.fallbackInjectedContexts.delete(pkt.contextId);
    if (!this.playout.clock.isActive(pkt.contextId)) this.playout.clear(pkt.contextId);

    for (const activeCtx of this.playout.clock.activeContexts()) {
      if (activeCtx !== pkt.contextId) this.cancelStaleGeneration(activeCtx, pkt.timestampMs);
    }

    this.generatingContextIds.clear();
    this.generatingContextIds.add(pkt.contextId);
    this.idleTimeout.setContextId(pkt.contextId);
    this.recordUserTurn(pkt.contextId, pkt.timestampMs, pkt.text);
    this.emitDebug("eos", "turn_complete", { context_id: pkt.contextId, text: pkt.text }, pkt.timestampMs);

    this.bus.push(Route.Main, make.stopIdleTimeout(pkt.contextId, Date.now(), true));

    const timing = this.timingFor(pkt.contextId);
    timing.eosMs = pkt.timestampMs;

    const fillerText = this.latencyFiller.start(pkt.contextId, pkt.text, pkt.timestampMs);
    if (fillerText) {
      timing.fillerUsed = true;
      timing.firstTtsTextMs ??= pkt.timestampMs;
      this.speakAside(pkt.contextId, fillerText);
      this.bus.push(Route.Background, make.metric(pkt.contextId, "filler.started", fillerText));
    }

    this.bus.push(
      Route.Main,
      make.userInput(pkt.contextId, Date.now(), pkt.text, languageFromTranscripts(pkt.transcripts)),
    );
  }

  private handleUserTurnCommitted(pkt: UserTurnCommittedPacket): void {
    this.generatingContextIds.delete(pkt.contextId);
    this.segmentation.endUserTurn(pkt.contextId);
    if (this.lastFinalizedContextId === pkt.contextId) return;
    this.lastFinalizedContextId = pkt.contextId;
    this.interaction.reset(pkt.contextId);
    this.currentTurnId = pkt.contextId;
    this.idleTimeout.setContextId(pkt.contextId);
    if (!this.firstTtsAudioFired.has(pkt.contextId)) {
      const timing = this.timingFor(pkt.contextId);
      if (timing.firstLlmDeltaMs === undefined) timing.eosMs ??= pkt.timestampMs;
    }
    this.emitDebug("eos", "turn_committed", {
      context_id: pkt.contextId, exchange_id: pkt.exchangeId, turn_id: pkt.turnId, text: pkt.text,
    }, pkt.timestampMs);
    this.bus.push(Route.Main, make.stopIdleTimeout(pkt.contextId, Date.now(), true));
    this.bus.push(Route.Main, make.userInput(pkt.contextId, Date.now(), pkt.text, languageFromTranscripts([])));
  }

  private handleAssistantResponseStarted(pkt: AssistantResponseStartedPacket): void {
    const timing = this.turnTimings.get(pkt.contextId);
    if (timing) timing.eosMs ??= pkt.timestampMs;
    this.respondingContextId = pkt.contextId;
    this.debugResponse("response_started", pkt);
  }

  private handleAssistantResponseCompleted(pkt: AssistantResponseCompletedPacket): void {
    this.bus.push(Route.Main, make.stopIdleTimeout(pkt.contextId, Date.now(), true));
    this.debugResponse("response_completed", pkt);
    this.lifeline.noteReply();
    this.finishResponse(pkt.contextId);
  }

  private handleAssistantResponseInterrupted(pkt: AssistantResponseInterruptedPacket): void {
    this.debugResponse("response_interrupted", pkt, { played_out_ms: String(pkt.playedOutMs) });
    this.finishResponse(pkt.contextId);
  }

  private finishResponse(contextId: string): void {
    if (this.respondingContextId !== contextId) return;
    this.respondingContextId = null;
    this.noteAgentQuiet();
  }

  private debugResponse(
    type: string,
    pkt: AssistantResponseStartedPacket | AssistantResponseCompletedPacket | AssistantResponseInterruptedPacket,
    extra: Record<string, string> = {},
  ): void {
    this.debugPush({
      component: "llm",
      type,
      data: { context_id: pkt.contextId, response_id: pkt.responseId, exchange_id: pkt.exchangeId, ...extra },
      timestampMs: pkt.timestampMs,
    });
  }

  private handleEosInterim(pkt: InterimEndOfSpeechPacket): void {
    this.emitDebug("eos", "interim", { context_id: pkt.contextId, text: pkt.text }, pkt.timestampMs);
  }

  private handleLlmDelta(pkt: LlmDeltaPacket): void {
    if (this.interruptedGenerationContextIds.has(pkt.contextId)) {
      this.bus.push(
        Route.Background,
        make.metric(pkt.contextId, "llm.delta_ignored_after_interrupt", String(pkt.text.length)),
      );
      return;
    }

    let deltaText = pkt.text;
    if (!this.firstLlmDeltaReceived.has(pkt.contextId)) {
      this.firstLlmDeltaReceived.add(pkt.contextId);
      const timing = this.turnTimings.get(pkt.contextId);
      if (timing) {
        this.noteToolsDone(pkt.contextId, pkt.timestampMs);
        timing.firstLlmDeltaMs ??= pkt.timestampMs;
      }
      if (this.latencyFiller.isActive(pkt.contextId)) {
        deltaText = this.latencyFiller.spliceLlmDelta(pkt.contextId, deltaText);
        this.bus.push(Route.Background, make.metric(pkt.contextId, "filler.spliced", "1"));
      }
      this.segmentation.onAssistantResponseStart(pkt.contextId);
    }

    this.segmentation.appendAssistantTranscript(pkt.contextId, deltaText);
    this.emit("agent_text_delta", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      delta: deltaText,
      iuId: this.segmentation.assistantIuId(pkt.contextId),
    });
    this.emitDebug("llm", "delta", { context_id: pkt.contextId, text: deltaText }, pkt.timestampMs);

    this.bufferTtsText(pkt.contextId, deltaText, pkt.timestampMs);
  }

  private handleLlmClientMessage(pkt: LlmClientMessagePacket): void {
    if (this.interruptedGenerationContextIds.has(pkt.contextId)) {
      this.bus.push(
        Route.Background,
        make.metric(pkt.contextId, "llm.client_message_ignored_after_interrupt", "1"),
      );
      return;
    }
    this.emit("agent_client_message", { tsMs: pkt.timestampMs, turnId: pkt.contextId, payload: pkt.payload });
  }

  private handleLlmDone(pkt: LlmResponseDonePacket): void {
    if (this.generatingContextIds.delete(pkt.contextId)) this.lifeline.noteReply();
    if (this.interruptedGenerationContextIds.has(pkt.contextId)) {
      this.ttsTextBuffers.delete(pkt.contextId);
      this.bus.push(Route.Background, make.metric(pkt.contextId, "llm.done_ignored_after_interrupt", "1"));
      return;
    }

    const audioAlreadyPlaying = this.firstTtsAudioFired.has(pkt.contextId);
    const spokenText = this.flushTtsText(pkt.contextId, pkt.timestampMs);
    this.segmentation.setAssistantTranscript(pkt.contextId, pkt.text);
    if (!audioAlreadyPlaying) {
      this.segmentation.onPlayoutComplete(pkt.contextId);
    }
    this.emit("agent_finished", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      iuId: this.segmentation.assistantIuId(pkt.contextId),
    });
    this.emitDebug("llm", "done", { context_id: pkt.contextId }, pkt.timestampMs);

    this.bus.push(Route.Main, make.startIdleTimeout(pkt.contextId, Date.now()));

    this.finishSpeech(pkt.contextId, spokenText);
  }

  private bufferTtsText(contextId: string, text: string, tsMs: number): void {
    let buffer = this.ttsTextBuffers.get(contextId);
    if (!buffer) {
      buffer = { unspoken: new SpeakableText(this.firstFragmentMinChars), emitted: "" };
      this.ttsTextBuffers.set(contextId, buffer);
    }
    this.speakReplyText(contextId, buffer, buffer.unspoken.push(text), tsMs);
  }

  private speakAside(contextId: string, text: string): void {
    this.timingFor(contextId).firstTtsTextMs ??= Date.now();
    this.sendToVoice(contextId, () => this.bus.push(Route.Main, make.ttsText(contextId, Date.now(), text)));
    this.playout.noteEmittedText(contextId, text);
    this.lifeline.oweSpeech(contextId, text);
  }

  private reportWaitingLineFault(contextId: string, cause: unknown): void {
    this.bus.push(Route.Critical, {
      kind: "pipeline.error",
      contextId,
      timestampMs: Date.now(),
      component: "pipeline",
      category: ErrorCategory.InternalFault,
      cause: cause instanceof Error ? cause : new Error(String(cause)),
      isRecoverable: true,
    });
  }

  private noteToolsStarted(contextId: string, toolName: string, tsMs: number): void {
    const timing = this.turnTimings.get(contextId);
    if (!timing || timing.firstLlmDeltaMs !== undefined) return;
    timing.toolsStartedMs ??= tsMs;
    (timing.toolNames ??= new Set()).add(toolName);
  }

  private noteToolsDone(contextId: string, tsMs: number): void {
    const timing = this.turnTimings.get(contextId);
    if (timing?.toolsStartedMs === undefined) return;
    const endMs = Math.min(tsMs, timing.firstTtsTextMs ?? tsMs);
    timing.toolsMs = (timing.toolsMs ?? 0) + Math.max(0, endMs - timing.toolsStartedMs);
    timing.toolsStartedMs = undefined;
  }

  private speakUnspoken(contextId: string, tsMs: number): void {
    const buffer = this.ttsTextBuffers.get(contextId);
    if (buffer) this.speakReplyText(contextId, buffer, buffer.unspoken.flush(), tsMs);
  }

  private speakReplyText(contextId: string, buffer: TtsTextBuffer, text: string, tsMs: number): string {
    const spoken = normalizeForSpeech(text);
    if (!spoken) return "";
    const timing = this.turnTimings.get(contextId);
    if (timing) timing.firstTtsTextMs ??= tsMs;
    this.sendToVoice(contextId, () => this.bus.push(Route.Main, make.ttsText(contextId, Date.now(), spoken)));
    buffer.emitted = appendVoiceText(buffer.emitted, spoken);
    this.playout.noteEmittedText(contextId, spoken);
    this.lifeline.oweSpeech(contextId, spoken);
    return spoken;
  }

  private flushTtsText(contextId: string, tsMs: number): string {
    const buffer = this.ttsTextBuffers.get(contextId);
    if (!buffer) return "";
    const tail = this.speakReplyText(contextId, buffer, buffer.unspoken.flush(), tsMs);
    if (tail) this.bus.push(Route.Background, make.metric(contextId, "tts.final_tail_flushed", tail));
    this.ttsTextBuffers.delete(contextId);
    this.latencyFiller.clear(contextId);
    this.firstLlmDeltaReceived.delete(contextId);
    return buffer.emitted.trim();
  }

  private cancelLatencyFillerTurn(contextId: string, timestampMs: number): void {
    const cancelled = this.latencyFiller.cancel(contextId);
    if (!cancelled) return;
    this.bus.push(Route.Background, make.metric(contextId, "filler.cancelled", cancelled.text, timestampMs));
    this.turnArbiter.emitInterruptDetected(contextId);
  }

  private handleLlmToolCall(pkt: LlmToolCallPacket): void {
    this.speakUnspoken(pkt.contextId, pkt.timestampMs);
    this.emit("agent_tool_call", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      id: pkt.toolId,
      name: pkt.toolName,
      args: pkt.toolArgs,
    });
    this.emitDebug("tool", "call_started", {
      context_id: pkt.contextId,
      tool_id: pkt.toolId,
      tool_name: pkt.toolName,
    }, pkt.timestampMs);

    const pending = this.pendingToolCues.get(pkt.contextId) ?? new Map<string, string>();
    if (pending.size === 0 && this.lifeline.canSpeak) this.waitingLines?.start(pkt.contextId, pkt.toolName);
    this.noteToolsStarted(pkt.contextId, pkt.toolName, pkt.timestampMs);
    pending.set(pkt.toolId, pkt.toolName);
    this.pendingToolCues.set(pkt.contextId, pending);
    this.emitToolCallCue(pkt.contextId, "started", pkt.toolId, pkt.toolName);
    if (this.delayCueAfterMs > 0) {
      const afterMs = this.delayCueAfterMs;
      this.scheduler.schedule(toolCueTimerKey(pkt.contextId, pkt.toolId), afterMs, () => {
        if (!this.pendingToolCues.get(pkt.contextId)?.has(pkt.toolId)) return;
        this.emitToolCallCue(pkt.contextId, "delayed", pkt.toolId, pkt.toolName, afterMs);
      });
    }
  }

  private emitToolCallCue(
    contextId: string,
    phase: "started" | "delayed" | "complete" | "failed",
    toolId: string,
    toolName: string,
    afterMs?: number,
  ): void {
    const tsMs = Date.now();
    this.emit("tool_call_cue", {
      tsMs,
      turnId: contextId,
      phase,
      toolId,
      toolName,
      ...(afterMs !== undefined ? { afterMs } : {}),
    });
    this.interaction.observe({
      kind: "delegate_state",
      contextId,
      timestampMs: tsMs,
      delegateInFlight: phase === "started" || phase === "delayed",
      toolCallPhase: phase,
    });
  }

  private resolveToolCue(contextId: string, toolId: string, phase: "complete" | "failed"): void {
    const pending = this.pendingToolCues.get(contextId);
    const toolName = pending?.get(toolId);
    if (toolName === undefined) return;
    pending!.delete(toolId);
    if (pending!.size === 0) {
      this.pendingToolCues.delete(contextId);
      this.waitingLines?.stop(contextId);
      this.noteToolsDone(contextId, Date.now());
    }
    this.scheduler.cancel(toolCueTimerKey(contextId, toolId));
    this.emitToolCallCue(contextId, phase, toolId, toolName);
  }

  private failPendingToolCues(contextId: string): void {
    const pending = this.pendingToolCues.get(contextId);
    if (!pending) return;
    for (const toolId of [...pending.keys()]) this.resolveToolCue(contextId, toolId, "failed");
  }

  private handleDelegateQuery(pkt: DelegateQueryPacket): void {
    this.emit("delegate_query", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      query: pkt.query,
      toolId: pkt.toolId,
      toolName: pkt.toolName,
    });
    this.emitDebug("delegate", "query", {
      context_id: pkt.contextId,
      query: pkt.query,
      ...(pkt.toolName ? { tool_name: pkt.toolName } : {}),
    }, pkt.timestampMs);
  }

  private handleDelegateResult(pkt: DelegateResultPacket): void {
    if (pkt.control && isConversationControlName(pkt.control.name)) {
      this.markConversationFlag(pkt.contextId);
    }
    this.emit("delegate_result", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      query: pkt.query,
      answer: pkt.answer,
      durationMs: pkt.durationMs,
      grounded: pkt.grounded,
      toolId: pkt.toolId,
      toolName: pkt.toolName,
      ...(pkt.control ? { control: pkt.control } : {}),
      ...(pkt.blocked ? { blocked: pkt.blocked } : {}),
    });
    this.emitDebug("delegate", "result", {
      context_id: pkt.contextId,
      duration_ms: String(pkt.durationMs),
      grounded: String(pkt.grounded),
    }, pkt.timestampMs);
  }

  private handleLlmToolResult(pkt: LlmToolResultPacket): void {
    this.resolveToolCue(pkt.contextId, pkt.toolId, "complete");
    this.emit("agent_tool_result", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      id: pkt.toolId,
      result: pkt.result,
      durationMs: 0,
    });
    this.emitDebug("tool", "call_completed", {
      context_id: pkt.contextId,
      tool_id: pkt.toolId,
      tool_name: pkt.toolName,
    }, pkt.timestampMs);
  }

  private handleConversationMetric(pkt: ConversationMetricPacket): void {
    if (isInfrastructureMetric(pkt.name)) this.markInfrastructureBreach(pkt.contextId);
    if (isConversationEvaluationMetric(pkt.name, pkt.value)) this.markConversationFlag(pkt.contextId);
    if (pkt.name === "input.cadence_stall_ms") {
      this.emitAcousticSignal(pkt.contextId, pkt.timestampMs, "cadence", { value: pkt.value });
    }
    if (pkt.name === "llm.call_started") {
      const timing = this.timingFor(pkt.contextId);
      timing.llmCallCount = (timing.llmCallCount ?? 0) + 1;
      return;
    }
    if (pkt.name === "llm.pass_ttft_ms") {
      const ttftMs = Number(pkt.value);
      if (!Number.isFinite(ttftMs)) return;
      const timing = this.timingFor(pkt.contextId);
      (timing.llmPassTtftMs ??= []).push(ttftMs);
    }
  }

  private emitAcousticSignal(
    contextId: string,
    timestampMs: number,
    signal: AcousticSignalPacket["signal"],
    payload?: Readonly<Record<string, unknown>>,
  ): void {
    this.bus.push(Route.Background, make.acousticSignal(contextId, timestampMs, signal, payload));
    this.metricsExporter.observeCounter?.(`acoustic.${signal}`, 1, {
      provider: this.observabilityDims.provider,
      model: this.observabilityDims.model,
      region: this.observabilityDims.region,
      layer: "conversation",
    });
  }

  private localizationStateFor(contextId: string): {
    infrastructureBreached: boolean;
    conversationFlagged: boolean;
  } {
    const existing = this.turnLocalizationStates.get(contextId);
    if (existing) return existing;
    const state = { infrastructureBreached: false, conversationFlagged: false };
    this.turnLocalizationStates.set(contextId, state);
    return state;
  }

  private markInfrastructureBreach(contextId: string): void {
    this.localizationStateFor(contextId).infrastructureBreached = true;
  }

  private markConversationFlag(contextId: string): void {
    this.localizationStateFor(contextId).conversationFlagged = true;
  }

  private emitTurnLocalization(contextId: string): void {
    if (this.emittedTurnLocalizations.has(contextId)) return;
    const state = this.localizationStateFor(contextId);
    this.emittedTurnLocalizations.add(contextId);
    this.bus.push(
      Route.Background,
      make.turnLocalization(
        contextId,
        Date.now(),
        localizeTurn(state),
        state.infrastructureBreached,
        state.conversationFlagged,
      ),
    );
  }

  private scheduleTurnLocalization(contextId: string): void {
    this.scheduler.schedule(turnLocalizationTimerKey(contextId), 0, () => {
      this.emitTurnLocalization(contextId);
    });
  }

  private handleUsageRecorded(pkt: UsageRecordedPacket): void {
    const prev = this.usageByStage.get(pkt.stage) ?? { stage: pkt.stage };
    const next: Record<string, unknown> = { ...prev };
    for (const field of USAGE_FIELDS) {
      const add = pkt[field];
      if (typeof add === "number") next[field] = ((prev[field] as number | undefined) ?? 0) + add;
    }
    this.usageByStage.set(pkt.stage, next as unknown as SessionStageUsage);

    const exporter = this.metricsExporter;
    if (exporter.observeCounter) {
      const tags = {
        stage: pkt.stage,
        provider: pkt.provider ?? "",
        model: pkt.model ?? "",
        layer: "infrastructure" as const,
      };
      for (const field of USAGE_FIELDS) {
        const value = pkt[field];
        if (typeof value === "number") exporter.observeCounter(`usage.${field}`, value, tags);
      }
    }
  }

  private emitSessionUsage(): void {
    if (this.usageByStage.size === 0) return;
    this.emit("usage", { tsMs: Date.now(), stages: [...this.usageByStage.values()] });
  }

  private handleTtsAudio(frame: Readonly<AudioFrameView>): void {
    assertAudioPayload(frame, frame.bytes);
    if (!this.firstTtsAudioFired.has(frame.contextId)) {
      this.firstTtsAudioFired.add(frame.contextId);
      this.watchdogs.clearVaqiIfContext(frame.contextId);
      const userStoppedMs = this.turnUserStoppedAtMs.get(frame.contextId);
      if (userStoppedMs !== undefined) {
        this.bus.push(
          Route.Background,
          make.metric(frame.contextId, "vaqi.latency_ms", String(frame.timestampMs - userStoppedMs)),
        );
        this.turnUserStoppedAtMs.delete(frame.contextId);
      }
      const timing = this.timingFor(frame.contextId);
      const anchored = timing.speechEndedMs !== undefined || timing.eosMs !== undefined;
      this.pendingTurnLatency.set(frame.contextId, frame.timestampMs);
      if (anchored && !this.generatingContextIds.has(frame.contextId)) this.flushPendingTurnLatency(frame.contextId);
    }

    const { bytes: audio, sampleRateHz } = frame;
    this.primarySpeakerGate.observeAssistantPlayout(audio, frame.encoding);
    this.watchdogs.armTtsStallTimer(frame.contextId);

    const audioDurationMs = estimateAudioDurationMs(audio, sampleRateHz, frame.encoding);
    const now = Date.now();
    this.playout.noteAudio(frame.contextId, audioDurationMs, now);
    this.echo?.noteAgentAudio(frame, now);
    this.lifeline.notePlayout();
    this.observeAssistantAudio(frame);

    const playoutEndMs = this.playout.clock.playoutEnd(frame.contextId);
    if (playoutEndMs !== undefined) this.waitingLines?.noteSoundUntil(playoutEndMs);
    if (!this.generatingContextIds.has(frame.contextId)) {
      this.idleTimeout.extend(playoutEndMs !== undefined ? Math.max(0, playoutEndMs - now) : audioDurationMs);
    }

    if (this.debugEvents.locked) {
      this.emitDebug("tts", "audio", { context_id: frame.contextId, bytes: String(audio.length) }, frame.timestampMs);
    }

    if (frame.encoding === "pcm_s16le" && this.hasMediaConsumer("record.assistant_audio")) {
      this.bus.push(Route.Media, make.recordAssistantAudio(frame.contextId, Date.now(), audio, sampleRateHz));
    }
  }

  private observeAssistantAudio(frame: Readonly<AudioFrameView>): void {
    const { contextId, timestampMs, sampleRateHz } = frame;
    if (!this.policyObservesAudio) {
      this.interaction.observe({ kind: "playout_tick", contextId, timestampMs, ttsActive: true });
      return;
    }
    const samples = lazyPcm16Samples(frame.bytes);
    this.interaction.observe({
      kind: "playout_tick",
      contextId,
      timestampMs,
      ttsActive: true,
      get audio() {
        return samples();
      },
      sampleRateHz,
    });
  }

  private handleTtsEnd(pkt: TextToSpeechEndPacket): void {
    this.generatingContextIds.delete(pkt.contextId);
    this.flushPendingTurnLatency(pkt.contextId);
    this.playout.noteSynthesisEnd(pkt.contextId);
    this.letPlayoutFinish(pkt.contextId);
    this.emitDebug("tts", "end", {});
    this.scheduleTurnLocalization(pkt.contextId);
    this.lifeline.noteSpeechEnd(pkt.contextId);
  }

  private letPlayoutFinish(contextId: string): void {
    const now = Date.now();
    this.playout.scheduleRelease(contextId, now);
    const playoutEndMs = this.playout.clock.playoutEnd(contextId);
    this.scheduleInteractionPlayoutTick(contextId, playoutEndMs === undefined ? 0 : Math.max(0, playoutEndMs - now));
    this.watchdogs.clearTtsStallTimerFor(contextId);
  }

  private scheduleInteractionPlayoutTick(contextId: string, delayMs: number): void {
    this.pendingInteractionPlayoutTimers.add(contextId);
    this.scheduler.schedule(interactionPlayoutTimerKey(contextId), delayMs, () => {
      this.pendingInteractionPlayoutTimers.delete(contextId);
      if (this.playout.clock.isActive(contextId)) return;
      this.segmentation.onPlayoutComplete(contextId);
      this.interaction.observe({
        kind: "playout_tick",
        contextId,
        timestampMs: Date.now(),
        ttsActive: false,
      });
      this.noteAgentQuiet();
    });
  }

  private cancelInteractionPlayoutTick(contextId: string): void {
    if (!this.pendingInteractionPlayoutTimers.delete(contextId)) return;
    this.scheduler.cancel(interactionPlayoutTimerKey(contextId));
  }

  private handleTtsPlayoutProgress(pkt: TextToSpeechPlayoutProgressPacket): void {
    this.cancelInteractionPlayoutTick(pkt.contextId);
    if (!this.interruptedGenerationContextIds.has(pkt.contextId)) {
      this.playout.noteProgress(pkt.contextId, pkt.complete, pkt.playedOutMs);
      this.echo?.notePlayed(pkt.contextId, pkt.playedOutMs, pkt.timestampMs);
    }
    if (pkt.complete) {
      this.segmentation.onPlayoutComplete(pkt.contextId);
    }
    this.interaction.observe({
      kind: "playout_tick",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
      playedOutMs: pkt.playedOutMs,
      ttsActive: !pkt.complete,
    });
    if (pkt.complete) this.noteAgentQuiet();
  }

  private handleTtsWordTimestamps(pkt: TextToSpeechWordTimestampsPacket): void {
    if (this.interruptedGenerationContextIds.has(pkt.contextId)) return;
    this.playout.noteWordTimestamps(pkt.contextId, pkt.words);
  }

  private handleInterruptDetected(pkt: InterruptionDetectedPacket): void {
    this.watchdogs.clearSttForceFinalizeIfContext(pkt.contextId);
    this.cancelInteractionPlayoutTick(pkt.contextId);
    const { playedOutMs, precision } = this.commitHeardReply(pkt.contextId);
    if (this.playout.emittedText(pkt.contextId)) {
      this.bus.push(
        Route.Background,
        make.metric(pkt.contextId, HEARD_PREFIX_PRECISION_METRIC, precision, pkt.timestampMs),
      );
    }
    if (precision === "estimated") {
      this.bus.push(
        Route.Background,
        make.metric(pkt.contextId, HEARD_PREFIX_ESTIMATED_METRIC, String(playedOutMs), pkt.timestampMs),
      );
    }
    this.interruptedGenerationContextIds.add(pkt.contextId);
    this.lifeline.noteInterruption(pkt);
    this.flushPendingTurnLatency(pkt.contextId);
    this.emitAcousticSignal(pkt.contextId, pkt.timestampMs, "interruption", {
      source: pkt.source,
    });
    this.dropGeneration(pkt.contextId);
    this.emitDebug("turn", "interrupt_detected", {
      context_id: pkt.contextId,
      source: pkt.source,
    }, pkt.timestampMs);

    this.bus.push(
      Route.Background,
      make.metric(
        pkt.contextId,
        "interrupt.onset_to_logic_cancel_ms",
        String(Math.max(0, Date.now() - pkt.timestampMs)),
      ),
    );

    this.bus.push(Route.Critical, make.stopIdleTimeout(pkt.contextId, Date.now(), true));
    if (this.plugins.has("stt")) {
      this.bus.push(Route.Critical, make.startIdleTimeout(`${pkt.contextId}-interrupted`, Date.now()));
    }

    this.bus.push(Route.Critical, make.recordAssistantTruncate(pkt.contextId, Date.now()));

    this.clearVoice(pkt.contextId, pkt.timestampMs);
    this.bus.push(Route.Critical, make.interruptLlm(pkt.contextId, pkt.timestampMs));
    this.bus.push(Route.Critical, make.interruptStt(pkt.contextId, pkt.timestampMs));
  }

  private commitHeardReply(contextId: string): HeardPrefixVerdict {
    const commit = this.playout.commitBargeIn(contextId);
    this.segmentation.onAssistantBargeIn(contextId, commit.playedOutMs);
    const isCutShort = this.generatingContextIds.has(contextId) || !this.playout.isAllHeard(contextId, commit);
    this.segmentation.setAssistantHeardPrefix(contextId, commit.heard, commit.playedOutMs, isCutShort);
    return commit;
  }

  private dropGeneration(contextId: string): void {
    this.failPendingToolCues(contextId);
    this.latencyFiller.cancel(contextId);
    this.generatingContextIds.delete(contextId);
    this.pendingTurnLatency.delete(contextId);
    this.turnTimings.delete(contextId);
    this.firstLlmDeltaReceived.delete(contextId);
    this.ttsTextBuffers.delete(contextId);
    this.playout.clear(contextId);
    this.watchdogs.clearTtsStallTimerFor(contextId);
    this.lifeline.forgetSpeech(contextId);
    this.noteAgentQuiet();
  }

  private cancelStaleGeneration(contextId: string, timestampMs: number): void {
    if (contextId === this.unheardReplyContextId) {
      this.unheardReplyContextId = null;
      this.heldReply = [];
      this.stopAwaitingCallerWords();
    }
    this.cancelInteractionPlayoutTick(contextId);
    this.commitHeardReply(contextId);
    this.interruptedGenerationContextIds.add(contextId);
    this.dropGeneration(contextId);
    this.bus.push(Route.Critical, make.recordAssistantTruncate(contextId, Date.now()));
    this.clearVoice(contextId, timestampMs);
    this.bus.push(Route.Critical, make.interruptLlm(contextId, timestampMs));
    this.bus.push(Route.Background, make.metric(contextId, "supersede.cancelled_stale_generation", "1"));
  }

  private handleComponentError(pkt: VoiceErrorPacket): void {
    this.markInfrastructureBreach(pkt.contextId);
    this.metricsExporter.observeCounter?.("error.stage", 1, {
      stage: pkt.component,
      category: pkt.category,
      layer: "infrastructure",
    });
    if (pkt.component !== "iu_ledger") {
      console.error(
        `VoiceAgentSession: ${pkt.component} error (${pkt.category}) in context "${pkt.contextId}": ${pkt.cause.message}`,
      );
    }
    this.emit("error", {
      tsMs: pkt.timestampMs,
      stage: `${pkt.component}.error`,
      category: pkt.category,
      message: pkt.cause.message,
    });

    this.emitDebug(pkt.component, "error", {
      category: pkt.category,
      message: pkt.cause.message,
      recoverable: String(pkt.isRecoverable),
    }, pkt.timestampMs);

    if (pkt.component === "llm" || pkt.component === "bridge") {
      this.failPendingToolCues(pkt.contextId);
      this.respondingContextId = null;
    }
    this.latencyFiller.clear(pkt.contextId);
    this.generatingContextIds.delete(pkt.contextId);
    const recoverable = typeof pkt.isRecoverable === "boolean" ? pkt.isRecoverable : isRecoverable(pkt.category);
    if (this._state !== SessionState.Ready) {
      if (!recoverable) void this.end(`${pkt.component}_error: ${pkt.category}`).catch(() => {});
      return;
    }
    this.lifeline.noteFailure(pkt, recoverable);
    if (!this.lifeline.isEnding) this.maybeSpeakErrorFallback(pkt);
    if (pkt.component === "tts") this.abandonReply(pkt.contextId);
    this.emitTurnLocalization(pkt.contextId);
  }

  private abandonReply(contextId: string): void {
    if (!contextId || this.interruptedGenerationContextIds.has(contextId)) return;
    this.commitHeardReply(contextId);
    this.interruptedGenerationContextIds.add(contextId);
    this.ttsTextBuffers.delete(contextId);
    this.failPendingToolCues(contextId);
    this.letPlayoutFinish(contextId);
    this.bus.push(Route.Critical, make.interruptLlm(contextId, Date.now()));
    this.bus.push(Route.Main, make.startIdleTimeout(`${contextId}-abandoned`, Date.now()));
  }

  private maybeSpeakErrorFallback(pkt: VoiceErrorPacket): void {
    if (pkt.component !== "llm") return;
    const contextId = pkt.contextId;
    if (!this.errorFallbackText) {
      this.bus.push(Route.Main, make.startIdleTimeout(contextId, Date.now()));
      return;
    }
    if (contextId.endsWith(FALLBACK_CONTEXT_SUFFIX)) return;
    if (this.fallbackInjectedContexts.has(contextId)) return;
    this.fallbackInjectedContexts.add(contextId);
    this.bus.push(Route.Background, make.metric(contextId, "error.fallback_spoken", pkt.component));
    this.bus.push(
      Route.Main,
      make.injectMessage(`${contextId}${FALLBACK_CONTEXT_SUFFIX}`, Date.now(), this.errorFallbackText),
    );
  }

  private handleInitFailed(pkt: InitializationFailedPacket): void {
    this.emit("error", {
      tsMs: pkt.timestampMs,
      stage: `init.${pkt.stage}`,
      category: ErrorCategory.InternalFault,
      message: `Initialization failed: ${pkt.stage}/${pkt.component} — ${pkt.cause.message}`,
    });
  }

  private handleInjectMessage(pkt: InjectMessagePacket): void {
    if (pkt.mode === "context") {
      const bridge = this.plugins.get("bridge") as (VoicePlugin & {
        injectContext?: (text: string) => void;
      }) | undefined;
      if (bridge?.injectContext) {
        bridge.injectContext(pkt.text);
      } else {
        console.warn("VoiceAgentSession: context injection requested but the bridge does not support injectContext");
      }
      return;
    }

    this.lifeline.oweSpeech(pkt.contextId, pkt.text);
    this.bus.push(Route.Main, make.llmDelta(pkt.contextId, Date.now(), pkt.text));
    this.bus.push(Route.Main, make.llmDone(pkt.contextId, Date.now(), pkt.text));
  }

  private handleSttReconfigure(pkt: SttReconfigurePacket): void {
    const stt = this.plugins.get("stt");
    if (stt?.sttReconfigure) {
      stt.sttReconfigure.reconfigure(pkt.partial);
      return;
    }
    console.warn(
      "VoiceAgentSession: stt.reconfigure requested but the STT plugin does not support sttReconfigure",
    );
  }

  private handleDisconnect(pkt: DisconnectRequestedPacket): void {
    this.emitDebug("session", "disconnect_requested", { reason: pkt.reason }, pkt.timestampMs);
    if (this._state === SessionState.Ready) this.lifeline.requestEnd(pkt);
    else void this.end(pkt.reason).catch(() => {});
  }

  private buildInitChain(): void {
    const steps: InitStep[] = [];
    this.applyEndpointingOwnerInvariant();

    for (const [name, plugin] of this.plugins) {
      if (!this.shouldInitializePlugin(plugin)) continue;
      steps.push({
        name,
        stage: pluginStage(name),
        run: () => {
          plugin.bindIuLedger?.(this.segmentation.ledger);
          plugin.bindTranscriptViews?.(this.segmentation.asTranscriptViews());
          plugin.bindIsListening?.(() => !this.lifeline.isEnding);
          return plugin.initialize(this.bus, this.config.plugins[name] ?? {});
        },
        cleanup: () => plugin.close(),
      });
    }

    if (
      this.activeInteractionPolicy === this.injectedInteractionPolicy &&
      isLifecycleInteractionPolicy(this.activeInteractionPolicy)
    ) {
      const policy = this.activeInteractionPolicy;
      steps.push({
        name: "interaction_policy",
        stage: InitStage.EOS,
        run: () => policy.initialize(this.config.interactionPolicyConfig ?? {}),
        cleanup: () => policy.close(),
      });
    }

    const orderedPluginSteps = steps.sort(
      (a, b) => stageOrder(a.stage) - stageOrder(b.stage),
    );
    this.modeSwitcher.register({
      textToAudioSteps: orderedPluginSteps,
      audioToTextCleanups: [...orderedPluginSteps]
        .reverse()
        .filter((step) => isAudioStage(step.stage))
        .map((step) => async () => {
          await step.cleanup?.();
        }),
    });

    orderedPluginSteps.push({
      name: "idle_timeout",
      stage: InitStage.Behavior,
      run: async () => {
        this.idleTimeout.start();
      },
      cleanup: async () => {
        this.idleTimeout.dispose();
      },
    });

    this.initSteps = orderedPluginSteps;
  }

  private applyEndpointingOwnerInvariant(): void {
    if (this.activeInteractionPolicy === this.injectedInteractionPolicy) {
      for (const [name, plugin] of this.plugins) {
        const capability = plugin.endpointingCapability;
        if (!capability || capability.owner !== "provider_stt") continue;
        if (!capability.disableConfig) {
          throw new Error(`interactionPolicy requires ${name} to expose endpointingCapability.disableConfig`);
        }
        this.config.plugins[name] = {
          ...(this.config.plugins[name] ?? {}),
          ...capability.disableConfig,
        };
      }
      return;
    }
    if (this.endpointingOwner === "timer") return;
    const owner: EndpointingOwner = this.endpointingOwner;
    const finalizers = [...this.plugins.entries()]
      .filter(([, plugin]) => plugin.endpointingCapability !== undefined);
    const enabledFinalizers = finalizers
      .filter(([, plugin]) => plugin.endpointingCapability?.owner === owner);
    if (finalizers.length > 0 && enabledFinalizers.length !== 1) {
      throw new Error(
        `endpointingOwner=${owner} requires exactly one registered ${owner} EOS finalizer; found ${String(enabledFinalizers.length)}`,
      );
    }
    for (const [name, plugin] of finalizers) {
      if (plugin.endpointingCapability?.owner === owner) continue;
      const disabled = plugin.endpointingCapability?.disableConfig;
      if (!disabled) continue;
      this.config.plugins[name] = {
        ...(this.config.plugins[name] ?? {}),
        ...disabled,
      };
    }
  }

  private warnIfSpeculationHasNoTrigger(): void {
    const plugins = [...this.plugins.values()].filter((plugin) => this.shouldInitializePlugin(plugin));
    if (!plugins.some((plugin) => plugin.speculative)) return;
    if (plugins.some((plugin) => plugin.endpointingCapability?.supportsSpeculative)) return;
    console.warn(
      "VoiceAgentSession: `speculative: true` has no effect because no active STT or EOS plugin emits eos.interim. " +
        "Use Deepgram Flux or TurnDetectorPlugin, or remove `speculative`.",
    );
    this.bus.push(Route.Background, make.metric("", "speculative.unsupported_stt", "1"));
  }

  private shouldInitializePlugin(plugin: VoicePlugin): boolean {
    const capability = plugin.endpointingCapability;
    if (!capability) return true;
    if (this.activeInteractionPolicy === this.injectedInteractionPolicy) {
      return capability.owner === "provider_stt";
    }
    if (this.endpointingOwner === "timer") return false;
    if (capability.owner === "smart_turn") return capability.owner === this.endpointingOwner;
    return true;
  }

  private emitDebug(component: string, type: string, data: Record<string, string>, timestampMs = Date.now()): void {
    this.debugPush({ component, type, data, timestampMs });
  }

  private latestActiveTtsContextId(): string {
    return this.playout.clock.latestActive();
  }
}
