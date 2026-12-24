// SPDX-License-Identifier: MIT
//
// Syrinx Kernel v2 — Voice Agent Session
//
// The central orchestrator. Wires together PipelineBus, plugins, init chain,
// error handler, idle timeout, mode switcher, and debug event stream.
//
// Breaking changes from v0.1:
//   - Plugins accept PipelineBus directly (no callbacks).
//   - Explicit init/finalize chains with stage-level error reporting.
//   - Categorized errors with recoverable flag.
//   - Priority bus with Critical/Main/Background routes.
//   - Unified ConversationEvent debug stream.
//   - Idle timeout with consecutive backoff.
//   - Mode switching (text ↔ audio).
//
// Backward compat: on/off event emitter stays for client-side consumers
// (bridges bus packets to legacy event names like "user_started_speaking").

import { PipelineBusImpl, Route, type PipelineBus } from "./pipeline-bus.js";
import { runInitChain, runFinalizeChain, type InitStep } from "./init-chain.js";
import type { VoicePlugin, PluginConfig, EndpointingOwner } from "./plugin-contract.js";
import { IdleTimeoutManager, type IdleTimeoutConfig } from "./idle-timeout.js";
import { ModeSwitcher } from "./mode-switcher.js";
import { createConversationEventStream, type ConversationEvent } from "./conversation-event.js";
import { isRecoverable } from "./error-handler.js";
import type {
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
  TtsWordTimestamp,
  SpeechToTextAudioPacket,
  SttResultPacket,
  SttInterimPacket,
  SttPartialPacket,
  TurnChangePacket,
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
  ModeSwitchRequestedPacket,
  StartIdleTimeoutPacket,
  StopIdleTimeoutPacket,
} from "./packets.js";
import {
  SessionState,
  InitStage,
  ErrorCategory,
} from "./packets.js";
import { LatencyFillerController } from "./latency-filler.js";
import { PrimarySpeakerGate } from "./primary-speaker-gate.js";
import { takeFirstFragment } from "./voice-text.js";
import { takeCompleteVoiceText, isCompleteVoiceText, appendVoiceText, normalizeForSpeech } from "./voice-text.js";
import {
  HEARD_PREFIX_ESTIMATED_METRIC,
  computeHeardAssistantPrefix,
} from "./heard-assistant-prefix.js";
import { TtsPlayoutClock } from "./tts-playout-clock.js";
import { TurnArbiter, isBackchannel } from "./turn-arbiter.js";
import { InteractionCoordinator } from "./interaction-coordinator.js";
import { isLifecycleInteractionPolicy, type InteractionPolicy, type WordTiming } from "./interaction-policy.js";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "./audio/pcm.js";
import {
  createLoudnessState,
  normalizeLoudness,
  type LoudnessConfig,
  type LoudnessState,
} from "./audio/loudness.js";
import { DeferInteractionPolicy } from "./policies/defer.js";
import { RuleBasedInteractionPolicy } from "./policies/rule-based.js";
import * as make from "./packet-factories.js";
import { pluginStage, stageOrder, isAudioStage } from "./init-stage-order.js";
import {
  estimatePcm16Duration,
  languageFromTranscripts,
  requireTtsAudioSampleRate,
  VoiceSessionWatchdogs,
} from "./voice-agent-session-util.js";
import { noopMetricsExporter, type MetricsExporter } from "./observability.js";
import { localizeTurn, type ObservabilityLayer } from "./observability.js";
import { ObservabilityObserver } from "./observability-observer.js";
import { TimerScheduler, type Scheduler } from "./scheduler.js";
import { TurnSegmentation } from "./iu-segmentation.js";
import type { IncrementalUnitId } from "./incremental-unit.js";
import type { IuLedger } from "./iu-ledger.js";

// =============================================================================
// Types
// =============================================================================

export interface VoiceAgentSessionConfig {
  /** Plugin configurations, keyed by plugin name. */
  plugins: Record<string, PluginConfig>;
  /** Idle timeout configuration. */
  idleTimeout?: Partial<IdleTimeoutConfig>;
  /** PipelineBus configuration. */
  busConfig?: {
    mainCapacity?: number;
    bgCapacity?: number;
    criticalBatchSize?: number;
    /** Diagnostic: how long each packet waited between push and dispatch. */
    onQueueDelay?: (kind: string, delayMs: number) => void;
  };
  /**
   * Maximum ms to wait for an STT final transcript after audio injection stops.
   * When this timer fires, asks the streaming STT provider to flush buffered audio.
   * Default: 7000 (endpointing + 2s grace)
   */
  sttForceFinalizeTimeoutMs?: number;
  /**
   * Minimum characters before the FIRST spoken chunk of a turn may be dispatched at
   * a clause boundary rather than waiting for a full sentence. Only the first
   * dispatch gates time-to-first-audio. 0 disables (always wait for a sentence).
   *
   * Default 25. An earlier default of 45 was measured against real replies and
   * never fired: it starts the scan PAST the clause boundary in a typical
   * sentence ("The deadline is March first," is 28 chars). Set 0 for HTTP-per-request TTS, where
   * an extra chunk means an extra synthesis call and can hurt continuity.
   */
  firstFragmentMinChars?: number;
  /**
   * Minimum sustained user-speech duration (ms) during assistant playback before a
   * barge-in is committed. Filters transient noise, clicks, and very short blips that
   * would otherwise falsely cut off the agent. The agent keeps speaking until the
   * user's speech is sustained past this threshold, then interruption fires
   * immediately. Set to 0 to disable the gate and interrupt on the first VAD speech
   * frame (legacy behavior). Default: 280 ms.
   */
  minInterruptionMs?: number;
  /**
   * When true (default), barge-in requires sustained speech from the enrolled
   * primary speaker (first user turn fingerprint) in addition to G1's time gate.
   * Non-primary / echo speech emits `interrupt.suppressed_non_primary`. When no
   * profile is enrolled yet, falls back to G1-only behavior.
   */
  primarySpeakerBargeInEnabled?: boolean;
  /**
   * When true, emit a short discourse connective via TTS at endpoint (before LLM
   * TTFB) and splice the real response in when it arrives. Off by default.
   */
  latencyFillerEnabled?: boolean;
  /**
   * Maximum ms after a user turn ends to wait for first assistant audio before
   * emitting a vaqi.missed_response metric (VAQI-M). 0 disables the check.
   * Default: 4000.
   */
  vaqiMissedResponseMs?: number;
  /**
   * Max ms of silence from the TTS provider AFTER it has begun producing audio for a
   * turn before the output is treated as a stalled provider. Guards against a TTS
   * provider that goes silent mid-utterance without `tts.end` or an error (dead air).
   * Armed only after the first `tts.audio`, so first-audio latency (which can be many
   * seconds on some providers, e.g. Gemini) is never watchdogged. On breach, a
   * recoverable `tts.error` (NetworkTimeout) is emitted so the turn fails visibly
   * instead of hanging. 0 disables. Default: 15000.
   */
  ttsStallMs?: number;
  /** Optional per-session Int16 RMS normalization for outbound assistant audio. Disabled by default. */
  outboundLoudness?: LoudnessConfig;
  /**
   * Max ms of silence on inbound user audio while the session is Ready before a
   * recoverable transport warning is emitted. Continuous streams (telephony, open
   * mic) should set this; push-to-talk / headless sessions leave at 0 (disabled).
   * Default: 0.
   */
  inputCadenceTimeoutMs?: number;
  /**
   * Spoken fallback when the reasoning (LLM) layer fails a turn with a recoverable
   * error. "Never fail silently" (Deepgram guide Ch3): rather than ending the turn in
   * unexplained silence, the agent speaks this line via the normal TTS path (which is
   * unaffected by an LLM failure). Empty string disables. Default: a brief apology.
   * (TTS/STT-failure fallback needs canned audio / a clarification prompt — out of scope.)
   */
  errorFallbackText?: string;
  /**
   * G3 (RFC bimodel-delegate-seam): ms a tool call may stay pending before the
   * `tool_call_cue` session event fires its time-triggered `"delayed"` phase — the
   * "still working" cue clients render during a long reasoner wait (cf. Vapi's
   * `request-response-delayed` + `timingMilliseconds`). 0 disables the delayed
   * phase; started/complete/failed always fire. Default: 2000.
   */
  delayCueAfterMs?: number;
  /**
   * Which component owns turn boundary (EOS) for this session. Defaults to
   * provider STT ownership; Smart Turn sessions must opt in explicitly.
   */
  endpointingOwner?: "provider_stt" | "smart_turn" | "timer";
  /** The front model owns full-duplex interaction (turn-taking + barge-in). When true, the session's
   *  InteractionPolicy runs observe-only (DeferInteractionPolicy) — Syrinx does not drive its own
   *  turn/interrupt decisions; the front's native decisions stand. Default: false (Syrinx drives).
   *  A realtime factory sets this from RealtimeAdapter.caps.supportsFullDuplex. */
  fullDuplex?: boolean;
  /** When true, Syrinx suppresses policy-timed backchannel cue packets (front/provider owns them). */
  emitsBackchannel?: boolean;
  /**
   * Optional interaction policy injected by the caller (learned controllers, Smart Turn policy, etc.).
   * When omitted, the session uses RuleBasedInteractionPolicy. When `fullDuplex` is true, the
   * coordinator runs observe-only via DeferInteractionPolicy regardless of this setting.
   */
  interactionPolicy?: InteractionPolicy;
  /** Config passed to `interactionPolicy.initialize` when the injected policy is lifecycle-capable. */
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

/**
 * Boundary timestamps a transport records during session startup.
 * An absent field means the boundary is unobservable on that host —
 * omit it rather than passing a zero.
 */
export interface SessionStartBoundaries {
  /**
   * Optional for the same reason every other boundary is: a host that cannot observe it
   * must omit it. On Cloudflare Workers `Date.now()` returns the time of the last I/O and
   * does not advance during execution, so a connect stamp taken before any I/O is the same
   * instant as the admission stamp — passing it would report `transportMs: 0`, a wrong zero
   * rather than a fast one. Absent, `totalMs` anchors on the earliest boundary that IS
   * observable and `transportMs` is omitted entirely.
   */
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
  /**
   * A tool-authored payload for the client UI (a card, a link, a form) — data, not
   * speech. Ordered against `agent_text_delta` for the same turn, since both are
   * folded from the same `llm.client_message`/`llm.delta` Route.Main stream. Dropped
   * (never emitted) for a turn already flagged in `interruptedGenerationContextIds`,
   * mirroring `agent_text_delta`'s barge-in behavior.
   */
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
  /**
   * G3: typed preamble/filler lifecycle for a pending tool call (Vapi-shaped:
   * started / delayed / complete / failed). `delayed` is time-triggered by
   * `delayCueAfterMs` while the call is still pending; `failed` fires on an LLM/bridge
   * error, a barge-in, or a superseding turn while pending (R5). Transports surface
   * these as `tool_call_*` wire messages — the standard "thinking" cue.
   */
  tool_call_cue: (event: { tsMs: number; turnId: string; phase: "started" | "delayed" | "complete" | "failed"; toolId: string; toolName: string; afterMs?: number }) => void;
  /**
   * Session startup latency from client connect intent to session ready to accept media.
   * Decomposition: transportMs (connect → admission start) + admissionMs (admission start →
   * admission end) + pluginInitMs (plugin init start → ready). A stage is omitted when the
   * host does not observe both ends of that boundary. `unattributedMs` is the explicit
   * residual after subtracting only the stages present. Emitted exactly once per session
   * that reaches ready; startup failures emit nothing.
   */
  session_start: (event: {
    tsMs: number;
    totalMs: number;
    transportMs?: number;
    admissionMs?: number;
    pluginInitMs?: number;
    unattributedMs: number;
  }) => void;
  /**
   * Per-turn latency decomposition, timestamped at the turn's first TTS audio.
   * When generation is still active at first audio, emission waits for `tts.end` so
   * provider passes that follow a spoken tool preamble are included in the totals.
   * `ttfaMs` is anchored to the real end of user speech (VAD speech-end, falling
   * back to the endpoint decision) — `fillerUsed` flags turns where a latency filler spoke
   * first, and `backchannelUsed` flags turns where a wait-gap cue played before the answer.
   * Decomposition: eouDelayMs (speech end → endpoint) + llmTtftMs (endpoint →
   * first LLM delta) + textAggregationMs (first LLM delta → first TTS text) +
   * ttsTtfbMs (first TTS text dispatched → first audio). A stage is omitted when the
   * front does not produce that Syrinx packet for this turn: realtime fronts may emit
   * provider audio directly, and provider-owned endpointing may complete after audio.
   * `unattributedMs` is the explicit residual after subtracting only the stages present.
   */
  turn_latency: (event: {
    tsMs: number;
    turnId: string;
    ttfaMs: number;
    anchor: "speech_end" | "eos";
    eouDelayMs?: number;
    llmTtftMs?: number;
    textAggregationMs?: number;
    ttsTtfbMs?: number;
    /**
     * Time this turn's latency-critical packets spent waiting to be dispatched.
     * Every other stage is derived from packet timestamps stamped at CREATION, so
     * none of them can see a handler parking the drain loop. Non-zero here means
     * some of the stages above are reporting less than the caller experienced.
     */
    queuedMs?: number;
    unattributedMs: number;
    llmCallCount?: number;
    llmPassTtftMs?: readonly number[];
    fillerUsed: boolean;
    backchannelUsed: boolean;
  }) => void;
  agent_first_audio: (event: { tsMs: number; turnId: string }) => void;
  agent_finished: (event: { tsMs: number; turnId: string; iuId: IncrementalUnitId } & Record<string, unknown>) => void;
  /**
   * End-of-session usage manifest — the total billable resource this session consumed,
   * summed per stage. Emitted once at close. This is the metering seam a host reads to
   * bill, cap spend, or attribute cost to a tenant; today only the LLM stage is populated
   * (STT/TTS producers are not yet wired), so `stages` may hold a single entry.
   */
  usage: (event: { tsMs: number; stages: readonly SessionStageUsage[] }) => void;
  error: (event: { tsMs: number; stage: string; category: string; message: string }) => void;
  closed: (event: { tsMs: number; reason: string }) => void;
  state_changed: (event: { tsMs: number; from: SessionState; to: SessionState }) => void;
}

/** Per-stage usage totals for a session. Absent fields were never reported by that stage. */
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

/** Packet kinds that sit on the time-to-first-audio path. */
const TTFA_PATH_KINDS = new Set(["stt.audio", "stt.result", "eos.turn_complete", "llm.delta", "tts.text", "tts.audio"]);

interface TtsTextBuffer {
  pending: string;
  emitted: string;
  /** Whether anything has been dispatched for this turn yet — the first chunk is the only one that gates TTFA. */
  dispatched?: boolean;
}

interface TurnTiming {
  speechEndedMs?: number;
  eosMs?: number;
  firstLlmDeltaMs?: number;
  firstTtsTextMs?: number;
  llmCallCount?: number;
  llmPassTtftMs?: number[];
  fillerUsed?: boolean;
  backchannelUsed?: boolean;
}

/** Suffix marking a context created to speak an error fallback, so it never recurses. */
const FALLBACK_CONTEXT_SUFFIX = ":error-fallback";

/**
 * Most policies never read the PCM, so convert it only on the first read.
 * An odd byte count is not PCM16: convert at once, so the error is raised here.
 */
function lazyPcm16Samples(bytes: Uint8Array): () => Int16Array {
  let samples = bytes.byteLength % 2 === 0 ? undefined : pcm16BytesToSamples(bytes);
  return () => (samples ??= pcm16BytesToSamples(bytes));
}

/** Scheduler key for a pending tool call's G3 delayed-cue timer. */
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

// =============================================================================
// Session Implementation
// =============================================================================

export class VoiceAgentSession {
  readonly bus: PipelineBus;
  readonly debugEvents: ReadableStream<ConversationEvent>;
  private readonly config: VoiceAgentSessionConfig;
  private readonly sttForceFinalizeTimeoutMs: number;
  private _state: SessionState = SessionState.Uninitialized;
  private plugins: Map<string, VoicePlugin> = new Map();
  private initSteps: InitStep[] = [];
  private idleTimeout: IdleTimeoutManager;
  private modeSwitcher: ModeSwitcher;
  private debugPush: (event: ConversationEvent) => void;
  /** True when a handler, a `bus.allPackets` reader or a `debugEvents` reader would see this kind. */
  private readonly hasMediaConsumer: (kind: string) => boolean;
  private eventListeners = new Map<string, Set<EventHandler<unknown>>>();
  private currentTurnId = "";
  private busStartPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  // Tracks which contexts are still playing out their TTS audio; turn-taking and
  // the stall watchdog key on this. Pure state — see TtsPlayoutClock.
  private readonly scheduler: Scheduler;
  private readonly ttsPlayout: TtsPlayoutClock;
  private interruptedGenerationContextIds = new Set<string>();
  // Turns whose generation is in-flight (eos.turn_complete emitted, not yet
  // finished/interrupted). Lets a client "stop" during the reasoner TTFT gap —
  // before any audio plays — still abort the turn (thinking-phase barge-in, B3).
  private generatingContextIds = new Set<string>();
  private ttsTextBuffers = new Map<string, TtsTextBuffer>();
  /** Dispatch lag accumulated by this turn's latency-critical packets. See emitTurnLatency. */
  private turnQueuedMs = new Map<string, number>();
  /** The turn currently accruing queue delay. Packets do not carry it themselves. */
  private currentLatencyContextId = "";
  private readonly minInterruptionMs: number;
  private readonly primarySpeakerGate: PrimarySpeakerGate;
  private readonly ruleBasedPolicy!: RuleBasedInteractionPolicy;
  private readonly injectedInteractionPolicy: InteractionPolicy | null;
  private readonly activeInteractionPolicy: InteractionPolicy;
  private readonly interaction!: InteractionCoordinator;
  private readonly latencyFiller: LatencyFillerController;
  private firstLlmDeltaReceived = new Set<string>();
  private readonly vaqiMissedResponseMs: number;
  private readonly ttsStallMs: number;
  private readonly outboundLoudnessConfig: LoudnessConfig | null;
  private readonly outboundLoudnessState: LoudnessState | null;
  private readonly inputCadenceTimeoutMs: number;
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
  /** Running usage totals per stage, summed across the session; emitted at close. */
  private readonly usageByStage = new Map<UsageStage, SessionStageUsage>();
  private speakerEnrollmentContextId: string | null = null;
  private firstTtsAudioFired = new Set<string>();
  private readonly pendingInteractionPlayoutTimers = new Set<string>();
  private readonly errorFallbackText: string;
  private fallbackInjectedContexts = new Set<string>();
  // G3: pending tool calls per context (toolId → toolName) driving the tool_call_cue lifecycle.
  private readonly delayCueAfterMs: number;
  private pendingToolCues = new Map<string, Map<string, string>>();
  private readonly endpointingOwner: "provider_stt" | "smart_turn" | "timer";
  private readonly firstFragmentMinChars: number;
  private readonly fullDuplex: boolean;
  private readonly emitsBackchannel: boolean;
  private userSpeaking = false;
  private lastFinalizedContextId = "";
  private readonly sttPartialWordTimings = new Map<string, readonly WordTiming[]>();
  private readonly wordTimestampsByContext = new Map<string, TtsWordTimestamp[]>();
  private readonly playedOutMsByContext = new Map<string, number>();
  private readonly turnLocalizationStates = new Map<
    string,
    { infrastructureBreached: boolean; conversationFlagged: boolean }
  >();
  private readonly emittedTurnLocalizations = new Set<string>();
  private readonly segmentation: TurnSegmentation;

  constructor(config: VoiceAgentSessionConfig) {
    const owner = config.endpointingOwner;
    if (owner !== undefined && owner !== "provider_stt" && owner !== "smart_turn" && owner !== "timer") {
      throw new Error(`Unsupported endpointingOwner: ${owner}`);
    }
    this.endpointingOwner = owner ?? "provider_stt";
    this.firstFragmentMinChars = config.firstFragmentMinChars ?? 25;
    this.fullDuplex = config.fullDuplex === true;
    this.emitsBackchannel = config.emitsBackchannel === true;
    this.config = config;
    this.outboundLoudnessConfig = config.outboundLoudness ?? null;
    this.outboundLoudnessState = this.outboundLoudnessConfig ? createLoudnessState() : null;
    this.scheduler = config.scheduler ?? new TimerScheduler();
    this.ttsPlayout = new TtsPlayoutClock(this.scheduler);
    this.sttForceFinalizeTimeoutMs = config.sttForceFinalizeTimeoutMs ?? 7000;
    this.minInterruptionMs = config.minInterruptionMs ?? 280;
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
    this.vaqiMissedResponseMs = config.vaqiMissedResponseMs ?? 4000;
    this.ttsStallMs = config.ttsStallMs ?? 15000;
    this.inputCadenceTimeoutMs = config.inputCadenceTimeoutMs ?? 0;
    this.errorFallbackText = config.errorFallbackText ?? "Sorry, I'm having trouble right now. Could you try again?";

    // Debug events
    const [stream, push] = createConversationEventStream();
    this.debugEvents = stream;
    this.debugPush = push;

    // PipelineBus
    const bus = new PipelineBusImpl({
      ...config.busConfig,
      onQueueDelay: (kind, delayMs) => {
        // Only the kinds on the time-to-first-audio path, and only real waits.
        if (delayMs >= 2 && TTFA_PATH_KINDS.has(kind)) {
          const ctx = this.currentLatencyContextId;
          if (ctx) this.turnQueuedMs.set(ctx, (this.turnQueuedMs.get(ctx) ?? 0) + delayMs);
        }
        config.busConfig?.onQueueDelay?.(kind, delayMs);
      },
      onPacket: (route, packet) => {
        this.debugPush({
          component: "bus",
          type: "packet",
          data: {
            context_id: packet.contextId,
            route: Route[route] ?? String(route),
            kind: packet.kind,
          },
          timestampMs: packet.timestampMs,
        });
      },
      onBackgroundDrop: (dropped) => {
        this.debugPush({
          component: "pipeline",
          type: "background_dropped",
          data: {
            context_id: dropped.contextId,
            kind: dropped.kind,
          },
          timestampMs: Date.now(),
        });
      },
    });
    this.bus = bus;
    this.hasMediaConsumer = (kind) =>
      bus.allPackets.locked || this.debugEvents.locked || bus.hasSubscribers(kind);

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

    this.injectedInteractionPolicy = config.interactionPolicy ?? null;
    this.ruleBasedPolicy = new RuleBasedInteractionPolicy({
      bus: this.bus,
      primarySpeakerGate: this.primarySpeakerGate,
      ttsPlayout: this.ttsPlayout,
      minInterruptionMs: this.minInterruptionMs,
    });
    const coordinatorPolicy: InteractionPolicy = this.fullDuplex
      ? new DeferInteractionPolicy()
      : (this.injectedInteractionPolicy ?? this.ruleBasedPolicy);
    this.activeInteractionPolicy = coordinatorPolicy;
    coordinatorPolicy.setAcousticSignalSink?.((signal) => {
      this.emitAcousticSignal(signal.contextId, signal.timestampMs, signal.signal, signal.payload);
    });
    this.interaction = new InteractionCoordinator({
      bus: this.bus,
      policy: coordinatorPolicy,
      executor: this.ruleBasedPolicy.arbiter,
      scheduler: this.scheduler,
      caps: { emitsBackchannel: this.emitsBackchannel },
      isUserSpeaking: () => this.userSpeaking,
      isTtsActive: () => this.ttsPlayout.activeContexts().length > 0,
      onBackchannelEmitted: (contextId) => {
        this.timingFor(contextId).backchannelUsed = true;
      },
      onDecisionApplied: (decision, obs) => {
        if (decision.kind === "backchannel") {
          this.segmentation.markBackchannel(obs.contextId);
        }
      },
      endpointingOwner: this.endpointingOwner,
      wasForceFinalized: (contextId) => this.watchdogs.wasForceFinalized(contextId),
    });
    this.watchdogs = new VoiceSessionWatchdogs({
      bus: this.bus,
      plugins: this.plugins,
      ttsPlayout: this.ttsPlayout,
      sttForceFinalizeTimeoutMs: this.sttForceFinalizeTimeoutMs,
      vaqiMissedResponseMs: this.vaqiMissedResponseMs,
      ttsStallMs: this.ttsStallMs,
      inputCadenceTimeoutMs: this.inputCadenceTimeoutMs,
      getSessionState: () => this._state,
      isGenerationInterrupted: (contextId) => this.interruptedGenerationContextIds.has(contextId),
      onVaqiMissedResponseFired: (contextId) => {
        this.turnUserStoppedAtMs.delete(contextId);
      },
      scheduler: this.scheduler,
    });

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

    // Idle timeout — starts after bus handlers are wired
    this.idleTimeout = new IdleTimeoutManager(this.bus, config.idleTimeout, this.scheduler);

    // Mode switcher
    this.modeSwitcher = new ModeSwitcher(this.bus);
  }

  private get turnArbiter(): TurnArbiter {
    return this.ruleBasedPolicy.arbiter;
  }

  // =========================================================================
  // Public API
  // =========================================================================

  get state(): SessionState {
    return this._state;
  }

  get currentContextId(): string {
    return this.currentTurnId;
  }

  /** Session-owned IU ledger — shared with plugins that segment or consume turns. */
  get iuLedger(): IuLedger {
    return this.segmentation.ledger;
  }

  speculativeTranscript(contextId?: string): readonly import("./transcript-views.js").TranscriptMessage[] {
    return this.segmentation.speculativeTranscript(contextId);
  }

  committedTranscript(contextId?: string): readonly import("./transcript-views.js").TranscriptMessage[] {
    return this.segmentation.committedTranscript(contextId);
  }

  /** Register a plugin. Must be called before start(). */
  registerPlugin(name: string, plugin: VoicePlugin): void {
    this.plugins.set(name, plugin);
  }

  /** Start the session. Runs init chain, starts bus draining. */
  async start(): Promise<void> {
    if (this._state !== SessionState.Uninitialized) {
      throw new Error(`Cannot start session in state ${this._state}`);
    }
    this._state = SessionState.Initializing;

    // 1. Wire all bus handlers
    this.wireBusHandlers();
    this.interaction.initialize();

    // 2. Start bus drain loop
    this.busStartPromise = this.bus.start();

    // 3. Build init chain from registered plugins
    this.buildInitChain();

    // 4. Run init chain
    try {
      await runInitChain(this.bus, this.initSteps);
    } catch (err) {
      this._state = SessionState.Failed;
      throw err;
    }

    this._state = SessionState.Ready;
  }

  /**
   * Best-effort warm of registered plugins' remote/expensive resources. Call after start() to
   * wake scaled-to-zero endpoints before the first user turn. The host decides when to invoke
   * this — it is not called automatically from start(). Never throws; failed plugin prewarms
   * are swallowed and may emit a prewarm.failed metric on the bus.
   */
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

  /** Shut down the session. Runs finalize chain in reverse order. */
  async close(): Promise<void> {
    if (this._state === SessionState.Closed) return;
    if (this.closePromise) return await this.closePromise;
    this.closePromise = this.closeOnce();
    return await this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    this._state = SessionState.Finalizing;

    // 1. Stop idle timeout
    this.idleTimeout.dispose();
    this.interaction.dispose();
    this.watchdogs.dispose();
    this.observabilityObserver.dispose();
    this.ttsPlayout.clear();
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

    // 2. Run finalize chain (reverse order)
    await runFinalizeChain(this.initSteps);

    // 2b. Emit the end-of-session usage manifest before the bus stops — the metering seam.
    this.emitSessionUsage();

    // 3. Stop bus
    this.bus.stop();
    await this.busStartPromise;

    // 4. Emit debug event
    this.emitDebug("session", "disconnected", { reason: "close" });

    this._state = SessionState.Closed;
  }

  /** Switch between text and audio mode. */
  async switchMode(mode: "text" | "audio"): Promise<void> {
    this.bus.push(Route.Main, make.modeSwitchRequested(this.currentTurnId, Date.now(), mode));
  }

  requestClientInterrupt(contextId: string): void {
    // Playing out → the arbiter owns the barge-in (primary-speaker reset + metrics).
    if (this.ttsPlayout.isActive(contextId)) {
      this.turnArbiter.commitClientInterrupt(contextId);
      return;
    }
    // Thinking-phase barge-in (B3): no audio yet, but a generation is in-flight —
    // abort it so "stop" during the reasoner TTFT gap is honored, not dropped.
    if (this.generatingContextIds.has(contextId)) {
      this.bus.push(Route.Critical, make.interruptDetected(contextId, Date.now(), "client"));
    }
  }

  // =========================================================================
  // Legacy Event Emitter (client-side consumers)
  // =========================================================================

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

  /**
   * Emit a decomposed session_start event from transport-recorded boundaries.
   * Safe to call twice — the second call is a no-op.
   */
  noteSessionStart(boundaries: SessionStartBoundaries): void {
    if (this.sessionStartEmitted) return;
    this.sessionStartEmitted = true;

    const { connectedAtMs, admissionStartedAtMs, admissionEndedAtMs, pluginInitStartedAtMs, readyAtMs } =
      boundaries;
    // Anchor on the earliest boundary the host could actually observe. When `connectedAtMs`
    // is absent the window starts at admission, so `totalMs` still measures a real span
    // rather than silently reporting the whole startup as zero.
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
      } catch {
        // Don't let listener errors crash the session
      }
    }
  }

  // =========================================================================
  // Bus Handler Wiring
  // =========================================================================

  private wireBusHandlers(): void {
    // Input pipeline
    this.bus.on("user.audio_received", this.handleUserAudio.bind(this));
    this.bus.on("user.text_received", this.handleUserText.bind(this));

    // STT results
    this.bus.on("stt.audio", this.handleSttAudio.bind(this));
    this.bus.on("stt.interim", this.handleSttInterim.bind(this));
    this.bus.on("stt.partial", this.handleSttPartial.bind(this));
    this.bus.on("stt.result", this.handleSttResult.bind(this));

    // VAD
    this.bus.on("vad.speech_started", this.handleVadSpeechStarted.bind(this));
    this.bus.on("vad.speech_activity", this.handleVadSpeechActivity.bind(this));
    this.bus.on("vad.speech_ended", this.handleVadSpeechEnded.bind(this));
    this.bus.on("vad.audio", this.handleVadAudioForSpeakerGate.bind(this));

    // EOS
    this.bus.on("turn.change", (pkt: TurnChangePacket) => {
      this.lastFinalizedContextId = "";
      if (pkt.previousContextId) {
        this.sttPartialWordTimings.delete(pkt.previousContextId);
        this.segmentation.resetContext(pkt.previousContextId);
        this.carryTurnTimingAcrossContextChange(pkt.previousContextId, pkt.contextId);
      }
      this.flushPendingTurnLatency(pkt.contextId);
    });
    this.bus.on("eos.turn_complete", this.handleTurnComplete.bind(this));
    this.bus.on("eos.interim", this.handleEosInterim.bind(this));

    // LLM
    this.bus.on("llm.delta", this.handleLlmDelta.bind(this));
    this.bus.on("llm.client_message", this.handleLlmClientMessage.bind(this));
    this.bus.on("llm.done", this.handleLlmDone.bind(this));
    this.bus.on("llm.tool_call", this.handleLlmToolCall.bind(this));
    this.bus.on("llm.tool_result", this.handleLlmToolResult.bind(this));
    this.bus.on("metric.conversation", this.handleConversationMetric.bind(this));
    this.bus.on("usage.recorded", (pkt) => this.handleUsageRecorded(pkt as UsageRecordedPacket));

    // Delegate (Responder-Thinker) observability — G2, RFC bimodel-delegate-seam
    this.bus.on("delegate.query", this.handleDelegateQuery.bind(this));
    this.bus.on("delegate.result", this.handleDelegateResult.bind(this));

    // TTS
    this.bus.on("tts.audio", this.handleTtsAudio.bind(this));
    this.bus.on("tts.end", this.handleTtsEnd.bind(this));
    this.bus.on("tts.playout_progress", this.handleTtsPlayoutProgress.bind(this));
    this.bus.on("tts.word_timestamps", this.handleTtsWordTimestamps.bind(this));

    // Interrupts
    this.bus.on("interrupt.detected", this.handleInterruptDetected.bind(this));

    // Errors
    this.bus.on("stt.error", this.handleComponentError.bind(this));
    this.bus.on("tts.error", this.handleComponentError.bind(this));
    this.bus.on("vad.error", this.handleComponentError.bind(this));
    this.bus.on("llm.error", this.handleComponentError.bind(this));
    this.bus.on("pipeline.error", this.handleComponentError.bind(this));

    // Lifecycle
    this.bus.on("init.failed", this.handleInitFailed.bind(this));

    // Behavior
    this.bus.on<StartIdleTimeoutPacket>("behavior.idle_timeout_start", (pkt) => {
      this.idleTimeout.handleStart(pkt);
    });
    this.bus.on<StopIdleTimeoutPacket>("behavior.idle_timeout_stop", (pkt) => {
      this.idleTimeout.handleStop(pkt);
    });

    // Injected messages — push through LLM path for natural TTS
    this.bus.on("inject.message", this.handleInjectMessage.bind(this));

    // Per-turn STT reconfigure (keyterms / endpointing / EOT thresholds)
    this.bus.on("stt.reconfigure", this.handleSttReconfigure.bind(this));

    // Disconnect
    this.bus.on("session.disconnect", this.handleDisconnect.bind(this));

    // Mode switching
    this.bus.on<ModeSwitchRequestedPacket>("mode.switch_requested", async (pkt) => {
      await this.modeSwitcher.handleSwitchRequested(pkt);
    });

    this.observabilityObserver.wire();
  }

  // =========================================================================
  // Handler Implementations
  // =========================================================================

  private handleUserAudio(pkt: UserAudioReceivedPacket): void {
    if (this.shouldEnrollPrimarySpeaker(pkt.contextId)) {
      this.primarySpeakerGate.enrollUserTurnChunk(pkt.audio);
    }
    if (this.hasMediaConsumer("record.user_audio")) {
      this.bus.push(Route.Media, make.recordUserAudio(pkt.contextId, pkt.timestampMs, pkt.audio));
    }
    this.bus.push(
      Route.Media,
      make.vadAudio(pkt.contextId, pkt.timestampMs, pkt.audio),
      make.sttAudio(pkt.contextId, pkt.timestampMs, pkt.audio),
    );
    if (this.endpointingOwner !== "provider_stt" && this.hasMediaConsumer("eos.audio")) {
      this.bus.push(Route.Media, make.eosAudio(pkt.contextId, pkt.timestampMs, pkt.audio));
    }

    this.debugPush({
      component: "input",
      type: "audio_received",
      data: { context_id: pkt.contextId, bytes: String(pkt.audio.length) },
      timestampMs: pkt.timestampMs,
    });

    this.observeAudioFrame(pkt);

    this.watchdogs.scheduleInputCadenceWatchdog(pkt.contextId);
  }

  private observeAudioFrame(pkt: UserAudioReceivedPacket): void {
    if (pkt.audio.byteLength < 2 || pkt.audio.byteLength % 2 !== 0) return;
    const samples = lazyPcm16Samples(pkt.audio);
    this.interaction.observe({
      kind: "audio_frame",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
      get audio() {
        return samples();
      },
      sampleRateHz: pkt.sampleRateHz ?? 16_000,
    });
  }

  private handleSttAudio(pkt: SpeechToTextAudioPacket): void {
    this.watchdogs.scheduleSttForceFinalize(pkt.contextId);
  }

  private handleUserText(pkt: UserTextReceivedPacket): void {
    // Typed input is an immediate turn end — but nothing endpointed it and no one
    // decided the caller stopped talking, because they typed. Label it as `text` so
    // the timeline never claims a speech endpointer fired on a typed turn.
    this.bus.push(
      Route.Main,
      make.eosTurnComplete(pkt.contextId, pkt.timestampMs, pkt.text, [], {
        owner: "text",
        reason: "typed",
      }),
    );
  }

  private handleSttPartial(pkt: SttPartialPacket): void {
    if (pkt.wordTimings) {
      this.sttPartialWordTimings.set(pkt.contextId, pkt.wordTimings);
    }
    this.segmentation.onSttPartial(pkt.contextId);
  }

  private handleSttInterim(pkt: SttInterimPacket): void {
    this.observeSttForBargeIn(pkt.contextId, pkt.timestampMs, pkt.text, "stt_partial");
    if (this.segmentation.isBackchannel(pkt.contextId)) return;
    this.segmentation.onSttPartial(pkt.contextId);
    this.currentTurnId = pkt.contextId;
    this.segmentation.recordUserTranscript(pkt.contextId, pkt.text);
    this.emit("user_input_partial", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      text: pkt.text,
      iuId: this.segmentation.requireTranscriptIu(pkt.contextId, "user"),
    });
    this.debugPush({
      component: "stt",
      type: "interim",
      data: { context_id: pkt.contextId, text: pkt.text },
      timestampMs: pkt.timestampMs,
    });
  }

  private handleSttResult(pkt: SttResultPacket): void {
    this.watchdogs.clearSttForceFinalizeIfContext(pkt.contextId);
    this.observeSttForBargeIn(pkt.contextId, pkt.timestampMs, pkt.text, "stt_final", pkt.confidence);
    if (this.segmentation.isBackchannel(pkt.contextId)) {
      this.debugPush({
        component: "stt",
        type: "final",
        data: {
          context_id: pkt.contextId,
          text: pkt.text,
          confidence: String(pkt.confidence),
        },
        timestampMs: pkt.timestampMs,
      });
      return;
    }
    this.segmentation.onSttPartial(pkt.contextId);
    this.segmentation.onSttResult(pkt.contextId);
    this.currentTurnId = pkt.contextId;
    this.segmentation.recordUserTranscript(pkt.contextId, pkt.text);
    this.emit("user_input_final", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      // The whole turn, not this one endpointed segment. A long utterance
      // arrives as several finals, and every consumer downstream keeps the last
      // message it saw -- so the last message must carry everything.
      text: this.segmentation.userTranscript(pkt.contextId) || pkt.text,
      confidence: pkt.confidence,
      iuId: this.segmentation.requireTranscriptIu(pkt.contextId, "user"),
    });
    this.debugPush({
      component: "stt",
      type: "final",
      data: {
        context_id: pkt.contextId,
        text: pkt.text,
        confidence: String(pkt.confidence),
      },
      timestampMs: pkt.timestampMs,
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

  // Deployments that delegate endpointing to the provider STT register no VAD
  // plugin, so vad.speech_started never fires and barge-in would stay dormant.
  // Provider transcripts arriving while TTS playout is active are the speech
  // evidence instead (echo of our own playout is mitigated by client AEC plus
  // the arbiter's backchannel / low-confidence suppression).
  private observeSttForBargeIn(
    contextId: string,
    timestampMs: number,
    text: string,
    kind: "stt_partial" | "stt_final",
    confidence?: number,
  ): void {
    const interruptedContextId =
      this.endpointingOwner === "provider_stt" && text.trim()
        ? this.latestActiveTtsContextId() ?? undefined
        : undefined;
    const wordTimings = this.sttPartialWordTimings.get(contextId);
    if (kind === "stt_partial") {
      this.interaction.observe({
        kind: "stt_partial",
        contextId,
        timestampMs,
        text,
        interruptedContextId,
        ...(wordTimings ? { wordTimings } : {}),
      });
      return;
    }
    this.interaction.observe({
      kind: "stt_final",
      contextId,
      timestampMs,
      text,
      confidence,
      interruptedContextId,
      ...(wordTimings ? { wordTimings } : {}),
    });
  }

  private handleVadSpeechStarted(pkt: VadSpeechStartedPacket): void {
    this.segmentation.beginTurn(pkt.contextId);
    this.lastFinalizedContextId = "";
    this.userSpeaking = true;

    if (this.latencyFiller.isFillerOnly(this.currentTurnId)) {
      this.cancelLatencyFillerTurn(this.currentTurnId, pkt.timestampMs);
    }

    this.emit("user_started_speaking", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
    });
    this.debugPush({
      component: "vad",
      type: "speech_started",
      data: {
        context_id: pkt.contextId,
        confidence: String(pkt.confidence),
      },
      timestampMs: pkt.timestampMs,
    });

    const interruptedContextId = this.latestActiveTtsContextId();
    if (!interruptedContextId) {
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

  private handleVadSpeechActivity(pkt: VadSpeechActivityPacket): void {
    this.interaction.observe({
      kind: "vad_speech_activity",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
    });
  }

  private handleVadSpeechEnded(pkt: VadSpeechEndedPacket): void {
    this.userSpeaking = false;
    this.emit("user_stopped_speaking", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
    });
    this.debugPush({
      component: "vad",
      type: "speech_ended",
      data: { context_id: pkt.contextId },
      timestampMs: pkt.timestampMs,
    });

    if (this.speakerEnrollmentContextId === pkt.contextId) {
      this.speakerEnrollmentContextId = null;
    }

    this.interaction.observe({
      kind: "vad_speech_ended",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
      hasActiveTts: Boolean(this.latestActiveTtsContextId()),
    });

    this.turnUserStoppedAtMs.set(pkt.contextId, pkt.timestampMs);
    this.timingFor(pkt.contextId).speechEndedMs = pkt.timestampMs;
    this.flushPendingTurnLatency(pkt.contextId);
    this.watchdogs.startVaqiMissedResponseTimer(pkt.contextId, pkt.timestampMs);
  }

  /**
   * A realtime front rotates its contextId when the provider starts responding
   * (`RealtimeBridge.onResponseStarted`), so the user-side anchors (`speechEndedMs`, `eosMs`)
   * are recorded under the PREVIOUS context while `tts.audio` — and therefore the
   * `turn_latency` emit — lands under the new one. Without carrying the record across the
   * rotation, `emitTurnLatency` finds no anchor and silently drops every native turn.
   *
   * Only fills gaps: anything the new context already recorded wins.
   */
  private carryTurnTimingAcrossContextChange(previousContextId: string, contextId: string): void {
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

  /** Emit a deferred turn_latency if one is pending, then clear it. Safe to call twice. */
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
    if (anchorMs === undefined) return; // text-injected or fallback turn — not a voice TTFA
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
    // Every stage above is derived from packet timestamps, which are stamped when a
    // packet is CREATED. A packet delayed behind a handler that parks the drain loop
    // still reports its original time, so parking is invisible to all of them — that
    // blindness hid three real defects. This is the time the turn's latency-critical
    // packets actually spent waiting to be dispatched.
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
    if (this.lastFinalizedContextId === pkt.contextId) {
      this.bus.push(Route.Background, make.metric(pkt.contextId, "eos.duplicate_dropped", "1"));
      return;
    }

    // A backchannel ("uh-huh", "okay") uttered WHILE the assistant is still speaking
    // is not a turn (B4). Dropping it here does two things: it does NOT cancel the
    // assistant's in-flight answer (the supersede path below would otherwise kill it),
    // and it does NOT spawn a second LLM response to the backchannel (the double-reply
    // bug). A backchannel with no assistant currently speaking IS a real turn — only
    // suppress when another context's TTS is actively playing. (English-only classifier
    // today — locale-aware backchannels are a separate improvement.)
    const otherTtsActive = this.ttsPlayout.activeContexts().some((c) => c !== pkt.contextId);
    if (otherTtsActive && isBackchannel(pkt.text)) {
      this.bus.push(Route.Background, make.metric(pkt.contextId, "turn.backchannel_dropped", pkt.text));
      this.emitAcousticSignal(pkt.contextId, pkt.timestampMs, "backchannel", { text: pkt.text });
      return;
    }

    if (this.emittedTurnLocalizations.has(pkt.contextId)) {
      this.emittedTurnLocalizations.delete(pkt.contextId);
      this.turnLocalizationStates.delete(pkt.contextId);
    }
    this.lastFinalizedContextId = pkt.contextId;
    this.interaction.reset(pkt.contextId);
    // The force-finalize flag has now been read by whoever emitted this eos (and
    // captured by the metrics tracker via its metric) — retire it so the per-call
    // Set does not grow unbounded on a stable transport contextId.
    this.watchdogs.clearForceFinalized(pkt.contextId);

    // Re-arm per-turn guard state for the next turn. Transports with a stable
    // per-call contextId (telephony callSid) reuse one id across turns, so these
    // Sets must be cleared at the turn boundary or turn 2+ inherits stale flags:
    // - firstTtsAudioFired: else vaqi.latency_ms is never emitted again
    // - interruptedGenerationContextIds: else turn N+1's LLM/TTS packets are dropped after a prior barge-in
    // - fallbackInjectedContexts: else only one error fallback can ever be spoken per call
    this.firstTtsAudioFired.delete(pkt.contextId);
    this.pendingTurnLatency.delete(pkt.contextId);
    this.interruptedGenerationContextIds.delete(pkt.contextId);
    this.fallbackInjectedContexts.delete(pkt.contextId);

    // Supersede (L1): a new turn must cancel any still-active prior-turn TTS or
    // generation. Without this, a false-EOS (early endpoint on a mid-sentence
    // pause) starts turn N, the user resumes, turn N's already-emitted audio
    // keeps synthesizing, and it plays over the user while turn N+1 is answered.
    // The bridge supersedes the *LLM*; only the session can stop the *TTS*.
    for (const activeCtx of this.ttsPlayout.activeContexts()) {
      if (activeCtx !== pkt.contextId) this.cancelStaleGeneration(activeCtx, pkt.timestampMs);
    }

    this.generatingContextIds.add(pkt.contextId);
    this.currentTurnId = pkt.contextId;
    this.idleTimeout.setContextId(pkt.contextId);

    this.segmentation.onSttPartial(pkt.contextId);
    this.segmentation.onSttResult(pkt.contextId);
    this.segmentation.recordUserTranscript(pkt.contextId, pkt.text);

    this.emit("user_input_final", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      // See handleSttResult: emit the accumulated turn, not the last segment.
      text: this.segmentation.userTranscript(pkt.contextId) || pkt.text,
      confidence: 1.0,
      iuId: this.segmentation.requireTranscriptIu(pkt.contextId, "user"),
    });
    this.debugPush({
      component: "eos",
      type: "turn_complete",
      data: { context_id: pkt.contextId, text: pkt.text },
      timestampMs: pkt.timestampMs,
    });

    // Stop idle timeout while the LLM processes. The user just spoke — that is
    // genuine engagement, so reset the idle *escalation* count (P2): a user who
    // answers the first "are you there?" must not be escalated straight to the
    // disconnect prompt later in the call.
    this.bus.push(Route.Main, make.stopIdleTimeout(pkt.contextId, Date.now(), true));

    const timing = this.timingFor(pkt.contextId);
    timing.eosMs = pkt.timestampMs;

    const fillerText = this.latencyFiller.start(pkt.contextId, pkt.text, pkt.timestampMs);
    if (fillerText) {
      timing.fillerUsed = true;
      timing.firstTtsTextMs ??= pkt.timestampMs;
      this.bus.push(Route.Main, make.ttsText(pkt.contextId, Date.now(), fillerText));
      this.bus.push(Route.Background, make.metric(pkt.contextId, "filler.started", fillerText));
    }

    this.bus.push(
      Route.Main,
      make.userInput(pkt.contextId, Date.now(), pkt.text, languageFromTranscripts(pkt.transcripts)),
    );
  }

  private handleEosInterim(pkt: InterimEndOfSpeechPacket): void {
    this.debugPush({
      component: "eos",
      type: "interim",
      data: { context_id: pkt.contextId, text: pkt.text },
      timestampMs: pkt.timestampMs,
    });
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
      if (timing) timing.firstLlmDeltaMs ??= pkt.timestampMs;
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
      iuId: this.segmentation.requireTranscriptIu(pkt.contextId, "assistant"),
    });
    this.debugPush({
      component: "llm",
      type: "delta",
      data: { context_id: pkt.contextId, text: deltaText },
      timestampMs: pkt.timestampMs,
    });

    this.bufferTtsText(pkt.contextId, deltaText, pkt.timestampMs);
  }

  /**
   * Folds `llm.client_message` (the wire form of a `client-message` ReasoningPart)
   * into `agent_client_message`. Deliberately never touches `bufferTtsText` or
   * `segmentation` — the hard requirement is that this payload can never become
   * spoken audio, and the only way to guarantee that is to never hand it to the
   * TTS-buffering path in the first place.
   */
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
    this.generatingContextIds.delete(pkt.contextId);
    if (this.interruptedGenerationContextIds.has(pkt.contextId)) {
      this.ttsTextBuffers.delete(pkt.contextId);
      this.bus.push(Route.Background, make.metric(pkt.contextId, "llm.done_ignored_after_interrupt", "1"));
      return;
    }

    const audioAlreadyPlaying = this.firstTtsAudioFired.has(pkt.contextId);
    const spokenText = this.flushTtsText(pkt.contextId, pkt.timestampMs);
    this.segmentation.setAssistantTranscript(pkt.contextId, pkt.text);
    // Text-only turns (no outbound audio yet): nothing will drive playout completion,
    // but the assistant IU must commit for committedTranscript and reasoner history.
    if (!audioAlreadyPlaying) {
      this.segmentation.onPlayoutComplete(pkt.contextId);
    }
    this.emit("agent_finished", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      iuId: this.segmentation.requireTranscriptIu(pkt.contextId, "assistant"),
    });
    this.debugPush({
      component: "llm",
      type: "done",
      data: { context_id: pkt.contextId },
      timestampMs: pkt.timestampMs,
    });

    // Start idle timeout after agent finishes
    this.bus.push(Route.Main, make.startIdleTimeout(pkt.contextId, Date.now()));

    this.bus.push(Route.Main, make.ttsDone(pkt.contextId, Date.now(), spokenText));
  }

  private bufferTtsText(contextId: string, text: string, tsMs?: number): void {
    const buffer = this.ttsTextBuffers.get(contextId) ?? { pending: "", emitted: "" };
    buffer.pending += text;
    let complete = takeCompleteVoiceText(buffer.pending);
    // Only the FIRST dispatch gates time-to-first-audio — later sentences are
    // synthesised while earlier audio is already playing. So if no sentence has
    // completed yet and nothing has been spoken for this turn, take an earlier
    // clause-boundary fragment instead of waiting for a terminator.
    if (!complete.text && buffer.dispatched !== true && this.firstFragmentMinChars > 0) {
      const fragment = takeFirstFragment(buffer.pending, this.firstFragmentMinChars);
      if (fragment.text) complete = fragment;
    }
    if (complete.text) {
      const timing = this.turnTimings.get(contextId);
      if (timing) timing.firstTtsTextMs ??= tsMs ?? Date.now();
      // Strip markdown before it reaches TTS, and track the SPOKEN form as the heard
      // prefix so barge-in truncation reconciles against what was actually said.
      const spoken = normalizeForSpeech(complete.text);
      // Stamped here, at the moment we hand the text to the bus. The packet's own
      // timestampMs is also creation-time, so neither sees dispatch lag — that is
      // what `queuedMs` below accounts for.
      this.bus.push(Route.Main, make.ttsText(contextId, Date.now(), spoken));
      buffer.emitted = appendVoiceText(buffer.emitted, spoken);
      buffer.dispatched = true;
    }
    buffer.pending = complete.remaining;
    this.ttsTextBuffers.set(contextId, buffer);
  }

  private flushTtsText(contextId: string, tsMs?: number): string {
    const buffer = this.ttsTextBuffers.get(contextId);
    if (!buffer) return "";
    const tail = normalizeForSpeech(buffer.pending.trim());
    if (tail) {
      const timing = this.turnTimings.get(contextId);
      if (timing) timing.firstTtsTextMs ??= tsMs ?? Date.now();
      this.bus.push(Route.Main, make.ttsText(contextId, Date.now(), tail));
      buffer.emitted = appendVoiceText(buffer.emitted, tail);
      buffer.pending = "";
      this.bus.push(
        Route.Background,
        make.metric(contextId, isCompleteVoiceText(tail) ? "tts.final_text_flushed" : "tts.final_tail_flushed", tail),
      );
    }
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
    this.emit("agent_tool_call", {
      tsMs: pkt.timestampMs,
      turnId: pkt.contextId,
      id: pkt.toolId,
      name: pkt.toolName,
      args: pkt.toolArgs,
    });
    this.debugPush({
      component: "tool",
      type: "call_started",
      data: {
        context_id: pkt.contextId,
        tool_id: pkt.toolId,
        tool_name: pkt.toolName,
      },
      timestampMs: pkt.timestampMs,
    });

    // G3: arm the typed preamble/filler lifecycle for this pending tool call.
    const pending = this.pendingToolCues.get(pkt.contextId) ?? new Map<string, string>();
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

  /** G3: resolve one pending tool call with a terminal cue phase. */
  private resolveToolCue(contextId: string, toolId: string, phase: "complete" | "failed"): void {
    const pending = this.pendingToolCues.get(contextId);
    const toolName = pending?.get(toolId);
    if (toolName === undefined) return;
    pending!.delete(toolId);
    if (pending!.size === 0) this.pendingToolCues.delete(contextId);
    this.scheduler.cancel(toolCueTimerKey(contextId, toolId));
    this.emitToolCallCue(contextId, phase, toolId, toolName);
  }

  /** G3: fail every pending tool call for a context (error / barge-in / supersede). */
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
    this.debugPush({
      component: "delegate",
      type: "query",
      data: {
        context_id: pkt.contextId,
        query: pkt.query,
        ...(pkt.toolName ? { tool_name: pkt.toolName } : {}),
      },
      timestampMs: pkt.timestampMs,
    });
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
    this.debugPush({
      component: "delegate",
      type: "result",
      data: {
        context_id: pkt.contextId,
        duration_ms: String(pkt.durationMs),
        grounded: String(pkt.grounded),
      },
      timestampMs: pkt.timestampMs,
    });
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
    this.debugPush({
      component: "tool",
      type: "call_completed",
      data: {
        context_id: pkt.contextId,
        tool_id: pkt.toolId,
        tool_name: pkt.toolName,
      },
      timestampMs: pkt.timestampMs,
    });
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

  private static readonly USAGE_FIELDS = [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "cachedInputTokens",
    "reasoningTokens",
    "audioSeconds",
    "characters",
  ] as const;

  private handleUsageRecorded(pkt: UsageRecordedPacket): void {
    // Accumulate into the per-stage running total. A missing field stays missing
    // (never coerced to 0) so an un-reported dimension is distinguishable from a real 0.
    const prev = this.usageByStage.get(pkt.stage) ?? { stage: pkt.stage };
    const next: Record<string, unknown> = { ...prev };
    for (const field of VoiceAgentSession.USAGE_FIELDS) {
      const add = pkt[field];
      if (typeof add === "number") next[field] = ((prev[field] as number | undefined) ?? 0) + add;
    }
    this.usageByStage.set(pkt.stage, next as unknown as SessionStageUsage);

    // Export each recorded unit as a counter, tagged low-cardinality only — same
    // discipline as turn_latency. provider/model are exemplar-safe; contextId is not,
    // and must never become a metric dimension (LiveKit caps at model/provider).
    const exporter = this.metricsExporter;
    if (exporter.observeCounter) {
      const tags = {
        stage: pkt.stage,
        provider: pkt.provider ?? "",
        model: pkt.model ?? "",
        layer: "infrastructure" as const,
      };
      for (const field of VoiceAgentSession.USAGE_FIELDS) {
        const value = pkt[field];
        if (typeof value === "number") exporter.observeCounter(`usage.${field}`, value, tags);
      }
    }
  }

  private emitSessionUsage(): void {
    if (this.usageByStage.size === 0) return;
    this.emit("usage", { tsMs: Date.now(), stages: [...this.usageByStage.values()] });
  }

  private handleTtsAudio(pkt: TextToSpeechAudioPacket): void {
    if (this.interruptedGenerationContextIds.has(pkt.contextId)) {
      this.bus.push(
        Route.Background,
        make.metric(pkt.contextId, "tts.audio_ignored_after_interrupt", String(pkt.audio.byteLength)),
      );
      return;
    }

    if (!this.firstTtsAudioFired.has(pkt.contextId)) {
      this.firstTtsAudioFired.add(pkt.contextId);
      this.watchdogs.clearVaqiIfContext(pkt.contextId);
      const userStoppedMs = this.turnUserStoppedAtMs.get(pkt.contextId);
      if (userStoppedMs !== undefined) {
        this.bus.push(
          Route.Background,
          make.metric(pkt.contextId, "vaqi.latency_ms", String(pkt.timestampMs - userStoppedMs)),
        );
        this.turnUserStoppedAtMs.delete(pkt.contextId);
      }
      if (this.generatingContextIds.has(pkt.contextId)) {
        this.pendingTurnLatency.set(pkt.contextId, pkt.timestampMs);
      } else {
        const timing = this.timingFor(pkt.contextId);
        if (timing.speechEndedMs !== undefined || timing.eosMs !== undefined) {
          this.emitTurnLatency(pkt.contextId, pkt.timestampMs);
        } else {
          this.pendingTurnLatency.set(pkt.contextId, pkt.timestampMs);
        }
      }
    }

    const audio = this.normalizeOutboundAudio(pkt.audio);
    // Transport subscribers receive this same packet after the core handler.
    if (audio !== pkt.audio) Object.assign(pkt, { audio });
    this.primarySpeakerGate.observeAssistantPlayout(audio);
    // Audio just arrived — (re)arm the stall watchdog for this turn's TTS output.
    this.watchdogs.armTtsStallTimer(pkt.contextId);

    // Mark active and advance this context's playout cursor by the chunk's
    // realtime duration.
    const sampleRateHz = requireTtsAudioSampleRate(pkt.sampleRateHz);
    const audioDurationMs = estimatePcm16Duration(audio, sampleRateHz);
    const now = Date.now();
    this.ttsPlayout.noteAudio(pkt.contextId, audioDurationMs, now);
    const samples = lazyPcm16Samples(audio);
    this.interaction.observe({
      kind: "playout_tick",
      contextId: pkt.contextId,
      timestampMs: pkt.timestampMs,
      ttsActive: true,
      get audio() {
        return samples();
      },
      sampleRateHz,
    });

    // Anchor the idle timer to when playout actually *ends* (P2), not to chunk
    // arrival. TTS streams faster than realtime, so extending by each chunk's
    // duration from arrival lets the timer fire mid-speech on a long answer.
    // playoutEnd() is cumulative across chunks, so this re-arms to durationMs
    // after the audio delivered so far finishes playing.
    const playoutEndMs = this.ttsPlayout.playoutEnd(pkt.contextId);
    this.idleTimeout.extend(playoutEndMs !== undefined ? Math.max(0, playoutEndMs - now) : audioDurationMs);

    this.debugPush({
      component: "tts",
      type: "audio",
      data: {
        context_id: pkt.contextId,
        bytes: String(audio.length),
      },
      timestampMs: pkt.timestampMs,
    });

    if (this.hasMediaConsumer("record.assistant_audio")) {
      this.bus.push(Route.Media, make.recordAssistantAudio(pkt.contextId, Date.now(), audio, sampleRateHz));
    }
  }

  private normalizeOutboundAudio(audio: Uint8Array): Uint8Array {
    if (
      !this.outboundLoudnessConfig ||
      !this.outboundLoudnessState ||
      audio.byteLength % 2 !== 0
    ) {
      return audio;
    }
    const samples = pcm16BytesToSamples(audio);
    return pcm16SamplesToBytes(
      normalizeLoudness(samples, this.outboundLoudnessState, this.outboundLoudnessConfig),
    );
  }

  private handleTtsEnd(pkt: TextToSpeechEndPacket): void {
    // Generation finished, but the streamed audio is still playing out. Keep the
    // context interruptible until its playout estimate elapses, then release it.
    this.generatingContextIds.delete(pkt.contextId);
    const firstAudioMs = this.pendingTurnLatency.get(pkt.contextId);
    if (firstAudioMs !== undefined) {
      this.pendingTurnLatency.delete(pkt.contextId);
      this.emitTurnLatency(pkt.contextId, firstAudioMs);
    }
    const now = Date.now();
    this.ttsPlayout.scheduleRelease(pkt.contextId, now);
    const playoutEndMs = this.ttsPlayout.playoutEnd(pkt.contextId);
    const remainingMs = playoutEndMs === undefined ? 0 : Math.max(0, playoutEndMs - now);
    this.scheduleInteractionPlayoutTick(pkt.contextId, remainingMs);
    this.watchdogs.clearTtsStallTimerFor(pkt.contextId);
    this.debugPush({
      component: "tts",
      type: "end",
      data: {},
      timestampMs: Date.now(),
    });
    this.scheduleTurnLocalization(pkt.contextId);
  }

  private scheduleInteractionPlayoutTick(contextId: string, delayMs: number): void {
    this.pendingInteractionPlayoutTimers.add(contextId);
    this.scheduler.schedule(interactionPlayoutTimerKey(contextId), delayMs, () => {
      this.pendingInteractionPlayoutTimers.delete(contextId);
      if (this.ttsPlayout.isActive(contextId)) return;
      this.segmentation.onPlayoutComplete(contextId);
      this.interaction.observe({
        kind: "playout_tick",
        contextId,
        timestampMs: Date.now(),
        ttsActive: false,
      });
    });
  }

  private cancelInteractionPlayoutTick(contextId: string): void {
    if (!this.pendingInteractionPlayoutTimers.delete(contextId)) return;
    this.scheduler.cancel(interactionPlayoutTimerKey(contextId));
  }

  private handleTtsPlayoutProgress(pkt: TextToSpeechPlayoutProgressPacket): void {
    this.cancelInteractionPlayoutTick(pkt.contextId);
    this.ttsPlayout.noteProgress(pkt.contextId, pkt.complete, pkt.playedOutMs);
    this.playedOutMsByContext.set(pkt.contextId, pkt.playedOutMs);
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
  }

  private handleTtsWordTimestamps(pkt: TextToSpeechWordTimestampsPacket): void {
    const existing = this.wordTimestampsByContext.get(pkt.contextId);
    if (existing) {
      for (const word of pkt.words) existing.push(word);
    } else {
      this.wordTimestampsByContext.set(pkt.contextId, [...pkt.words]);
    }
  }

  private computeHeardAssistantPrefix(contextId: string): { heard: string; usedEstimate: boolean } {
    return computeHeardAssistantPrefix({
      emittedText: this.ttsTextBuffers.get(contextId)?.emitted ?? "",
      playedOutMs: this.playedOutMsByContext.get(contextId),
      wordTimestamps: this.wordTimestampsByContext.get(contextId),
    });
  }

  private clearAssistantTranscriptState(contextId: string): void {
    this.wordTimestampsByContext.delete(contextId);
    this.playedOutMsByContext.delete(contextId);
  }

  private handleInterruptDetected(pkt: InterruptionDetectedPacket): void {
    this.cancelInteractionPlayoutTick(pkt.contextId);
    const playedMs = this.ttsPlayout.positionMs(pkt.contextId) ?? 0;
    const { heard, usedEstimate } = this.computeHeardAssistantPrefix(pkt.contextId);
    this.segmentation.onAssistantBargeIn(pkt.contextId, playedMs);
    if (
      usedEstimate &&
      (this.ttsTextBuffers.get(pkt.contextId)?.emitted ?? "").trim().length > 0
    ) {
      this.bus.push(
        Route.Background,
        make.metric(pkt.contextId, HEARD_PREFIX_ESTIMATED_METRIC, String(playedMs), pkt.timestampMs),
      );
    }
    if (usedEstimate || heard) {
      this.segmentation.setAssistantHeardPrefix(pkt.contextId, heard, playedMs);
    }
    this.interruptedGenerationContextIds.add(pkt.contextId);
    this.failPendingToolCues(pkt.contextId); // G3: the aborted delegate's cue fails (R5)
    this.latencyFiller.cancel(pkt.contextId);
    // A barged turn still produced first audio, and its TTFA is a real measurement.
    // Deferring emission to tts.end (so later tool passes are counted) must not make
    // interrupted turns vanish from the metric: barge-in correlates with slow turns,
    // so silently dropping them biases the sample toward the fast ones — the worst
    // turns would disappear from exactly the number meant to detect them.
    this.flushPendingTurnLatency(pkt.contextId);
    this.emitAcousticSignal(pkt.contextId, pkt.timestampMs, "interruption", {
      source: pkt.source,
    });
    this.turnTimings.delete(pkt.contextId);
    this.firstLlmDeltaReceived.delete(pkt.contextId);
    this.ttsTextBuffers.delete(pkt.contextId);
    this.clearAssistantTranscriptState(pkt.contextId);
    this.ttsPlayout.release(pkt.contextId);
    this.watchdogs.clearTtsStallTimerFor(pkt.contextId);
    this.debugPush({
      component: "turn",
      type: "interrupt_detected",
      data: {
        context_id: pkt.contextId,
        source: pkt.source,
      },
      timestampMs: pkt.timestampMs,
    });

    this.bus.push(
      Route.Background,
      make.metric(
        pkt.contextId,
        "interrupt.onset_to_logic_cancel_ms",
        String(Math.max(0, Date.now() - pkt.timestampMs)),
      ),
    );

    // Stop idle timeout
    this.bus.push(Route.Critical, make.stopIdleTimeout(pkt.contextId, Date.now(), true));

    this.bus.push(Route.Critical, make.recordAssistantTruncate(pkt.contextId, Date.now()));

    // Interrupt TTS, then LLM
    this.bus.push(Route.Critical, make.interruptTts(pkt.contextId, pkt.timestampMs));
    this.bus.push(Route.Critical, make.interruptLlm(pkt.contextId, pkt.timestampMs));
    // Reset STT transcript state too, so a barge-in cannot leak stale finalized
    // segments into the next turn when a client reuses the same contextId
    // (the provider STT plugins listen for interrupt.stt; previously unfired).
    this.bus.push(Route.Critical, make.interruptStt(pkt.contextId, pkt.timestampMs));
    this.generatingContextIds.delete(pkt.contextId);
  }

  /**
   * Cancel a stale prior-turn generation/playout when a new turn supersedes it
   * (L1). Mirrors the interrupt teardown but without the barge-in metrics — this
   * is a turn boundary, not a user interruption. Stops leftover TTS audio, aborts
   * the LLM, and drops late deltas/audio for the stale context.
   */
  private cancelStaleGeneration(contextId: string, timestampMs: number): void {
    this.cancelInteractionPlayoutTick(contextId);
    this.interruptedGenerationContextIds.add(contextId);
    this.failPendingToolCues(contextId); // G3: a superseded turn's pending cue fails
    this.generatingContextIds.delete(contextId);
    this.pendingTurnLatency.delete(contextId);
    this.latencyFiller.cancel(contextId);
    this.turnTimings.delete(contextId);
    this.firstLlmDeltaReceived.delete(contextId);
    this.ttsTextBuffers.delete(contextId);
    this.clearAssistantTranscriptState(contextId);
    this.ttsPlayout.release(contextId);
    this.watchdogs.clearTtsStallTimerFor(contextId);
    this.bus.push(Route.Critical, make.recordAssistantTruncate(contextId, Date.now()));
    this.bus.push(Route.Critical, make.interruptTts(contextId, timestampMs));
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
    this.emit("error", {
      tsMs: pkt.timestampMs,
      stage: `${pkt.component}.error`,
      category: pkt.category,
      message: pkt.cause.message,
    });

    this.debugPush({
      component: pkt.component,
      type: "error",
      data: {
        category: pkt.category,
        message: pkt.cause.message,
        recoverable: String(pkt.isRecoverable),
      },
      timestampMs: pkt.timestampMs,
    });

    // G3: an LLM/bridge error while a tool call is pending means no result is coming.
    if (pkt.component === "llm" || pkt.component === "bridge") {
      this.failPendingToolCues(pkt.contextId);
    }
    this.latencyFiller.clear(pkt.contextId);
    this.generatingContextIds.delete(pkt.contextId);
    // The packet's own recoverability verdict is authoritative when present: the
    // bus marks handler exceptions (pipeline.error) recoverable by design — one
    // misbehaving handler must degrade the turn, not kill the whole call.
    const recoverable = typeof pkt.isRecoverable === "boolean" ? pkt.isRecoverable : isRecoverable(pkt.category);
    if (!recoverable) {
      // Fatal error — close session
      void this.close().catch(() => {
        // Best effort
      });
      return;
    }
    // Recoverable errors are handled by individual component retry logic. But never
    // leave the caller in unexplained silence: if the reasoning layer failed the turn,
    // speak a graceful fallback (G4 — Deepgram guide "never fail silently").
    this.maybeSpeakErrorFallback(pkt);
    this.emitTurnLocalization(pkt.contextId);
  }

  private maybeSpeakErrorFallback(pkt: VoiceErrorPacket): void {
    if (!this.errorFallbackText) return;
    // Only the reasoning layer: a TTS/STT failure can't reliably use the same TTS path
    // for a fallback (that needs canned audio / a clarification prompt — out of scope).
    if (pkt.component !== "llm") return;
    const contextId = pkt.contextId;
    if (contextId.endsWith(FALLBACK_CONTEXT_SUFFIX)) return; // never fall back for a fallback
    if (this.fallbackInjectedContexts.has(contextId)) return; // at most once per turn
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

    // Inject as synthetic LLM output — goes through normal TTS path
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
    this.emit("closed", { tsMs: pkt.timestampMs, reason: pkt.reason });
    this.debugPush({
      component: "session",
      type: "disconnect_requested",
      data: { reason: pkt.reason },
      timestampMs: pkt.timestampMs,
    });
    void this.close().catch(() => {
      // Best effort
    });
  }

  // =========================================================================
  // Init Chain
  // =========================================================================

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

    // Behavior is always last (idle timeout, max session)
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

  // =========================================================================
  // Helpers
  // =========================================================================

  private emitDebug(
    component: string,
    type: string,
    data: Record<string, string>,
  ): void {
    this.debugPush({
      component,
      type,
      data,
      timestampMs: Date.now(),
    });
  }

  private latestActiveTtsContextId(): string {
    return this.ttsPlayout.latestActive();
  }
}
