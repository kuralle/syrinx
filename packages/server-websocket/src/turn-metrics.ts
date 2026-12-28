import {
  type AssistantResponseStartedPacket,
  type UserTurnCommittedPacket,
  Route,
  type ConversationMetricPacket,
  type EndOfSpeechPacket,
  type InterruptTtsPacket,
  type LlmDeltaPacket,
  type PipelineBus,
  type SttResultPacket,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TextToSpeechPlayoutProgressPacket,
  type TextToSpeechPlayoutStartedPacket,
  type TurnEndOwner,
  type TurnEndReason,
  type VadSpeechEndedPacket,
  type VoiceAgentSession,
  type VoiceAgentSessionEvents,
} from "@kuralle-syrinx/core";

export type TurnLatencyEvent = Parameters<VoiceAgentSessionEvents["turn_latency"]>[0];

export interface TurnTimestampState {
  speechEndMs: number;
  sttFinalMs: number;
  eosMs: number;
  vadStopHangoverMs: number;
  textReadyMs: number;
  firstAudioByteMs: number;
  firstAudioPlayedMs: number;
  lastAudioPlayedMs: number;
  endpointingOwner?: TurnEndOwner;
  endpointingReason?: TurnEndReason;
  forceFinalized?: boolean;
  retrievalMs?: number;
  turnLatency?: TurnLatencyEvent;
}

export interface BrowserMetricsMessage {
  readonly type: "metrics";
  readonly turnId: string;
  readonly correlationId: string;
  readonly ttfaMs: number;
  readonly anchor: "speech_end" | "eos";
  readonly unattributedMs: number;
  readonly parts: TurnLatencyEvent["parts"];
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
  readonly eouBudgetMs?: {
    readonly vadStopHangoverMs?: number;
    readonly sttFinalDelayMs?: number;
    readonly endpointDelayMs?: number;
    readonly totalMs?: number;
  };
  readonly endpointingOwner?: TurnEndOwner;
  readonly endpointingReason?: TurnEndReason;
}

export const CORE_METRICS_FIELDS = [
  "type",
  "turnId",
  "correlationId",
  "ttfaMs",
  "anchor",
  "unattributedMs",
  "speechEndMs",
  "textReadyMs",
  "firstAudioByteMs",
  "eouBudgetMs",
] as const;

function positiveDelta(endMs: number, startMs: number): number | undefined {
  if (endMs <= 0 || startMs <= 0 || endMs < startMs) return undefined;
  return endMs - startMs;
}

function buildEouBudgetMs(state: TurnTimestampState): BrowserMetricsMessage["eouBudgetMs"] {
  const sttFinalDelayMs = positiveDelta(state.sttFinalMs, state.speechEndMs);
  const endpointDelayMs = positiveDelta(state.eosMs, state.sttFinalMs);
  const vadStopHangoverMs = state.vadStopHangoverMs > 0 ? state.vadStopHangoverMs : undefined;
  const totalMs =
    (vadStopHangoverMs ?? 0) +
      (positiveDelta(state.eosMs, state.speechEndMs) ?? sttFinalDelayMs ?? 0) || undefined;

  if (
    vadStopHangoverMs === undefined &&
    sttFinalDelayMs === undefined &&
    endpointDelayMs === undefined &&
    totalMs === undefined
  ) {
    return undefined;
  }
  return {
    ...(vadStopHangoverMs !== undefined ? { vadStopHangoverMs } : {}),
    ...(sttFinalDelayMs !== undefined ? { sttFinalDelayMs } : {}),
    ...(endpointDelayMs !== undefined ? { endpointDelayMs } : {}),
    ...(totalMs !== undefined ? { totalMs } : {}),
  };
}

function computeTtfaPlayedMs(turnLatency: TurnLatencyEvent, state: TurnTimestampState): number | undefined {
  if (state.firstAudioPlayedMs <= 0) return undefined;
  const anchorTimestampMs = turnLatency.anchor === "speech_end" ? state.speechEndMs : state.eosMs;
  if (anchorTimestampMs <= 0) return undefined;
  return state.firstAudioPlayedMs - anchorTimestampMs;
}

export function buildBrowserMetricsMessage(
  turnId: string,
  state: TurnTimestampState,
): BrowserMetricsMessage | undefined {
  const turnLatency = state.turnLatency;
  if (!turnLatency) return undefined;

  const endpointingOwner = state.endpointingOwner;
  const endpointingReason = state.forceFinalized === true ? "force_finalized" : state.endpointingReason;
  const eouBudgetMs = buildEouBudgetMs(state);
  const ttfaPlayedMs = computeTtfaPlayedMs(turnLatency, state);

  return {
    type: "metrics",
    turnId,
    correlationId: turnId,
    ttfaMs: turnLatency.ttfaMs,
    anchor: turnLatency.anchor,
    unattributedMs: turnLatency.unattributedMs,
    parts: turnLatency.parts,
    ...(turnLatency.eouDelayMs !== undefined ? { eouDelayMs: turnLatency.eouDelayMs } : {}),
    ...(state.retrievalMs !== undefined ? { retrievalMs: state.retrievalMs } : {}),
    ...(turnLatency.llmTtftMs !== undefined ? { llmTtftMs: turnLatency.llmTtftMs } : {}),
    ...(turnLatency.textAggregationMs !== undefined ? { textAggregationMs: turnLatency.textAggregationMs } : {}),
    ...(turnLatency.ttsTtfbMs !== undefined ? { ttsTtfbMs: turnLatency.ttsTtfbMs } : {}),
    ...(turnLatency.queuedMs !== undefined ? { queuedMs: turnLatency.queuedMs } : {}),
    ...(turnLatency.llmCallCount !== undefined ? { llmCallCount: turnLatency.llmCallCount } : {}),
    fillerUsed: turnLatency.fillerUsed,
    backchannelUsed: turnLatency.backchannelUsed,
    ...(state.speechEndMs > 0 ? { speechEndMs: state.speechEndMs } : {}),
    ...(state.textReadyMs > 0 ? { textReadyMs: state.textReadyMs } : {}),
    ...(state.firstAudioByteMs > 0 ? { firstAudioByteMs: state.firstAudioByteMs } : {}),
    ...(state.firstAudioPlayedMs > 0 ? { firstAudioPlayedMs: state.firstAudioPlayedMs } : {}),
    ...(state.lastAudioPlayedMs > 0 ? { lastAudioPlayedMs: state.lastAudioPlayedMs } : {}),
    ...(ttfaPlayedMs !== undefined ? { ttfaPlayedMs } : {}),
    ...(eouBudgetMs !== undefined ? { eouBudgetMs } : {}),
    ...(endpointingOwner !== undefined ? { endpointingOwner } : {}),
    ...(endpointingReason !== undefined ? { endpointingReason } : {}),
  };
}

function emptyTurnState(): TurnTimestampState {
  return {
    speechEndMs: 0,
    sttFinalMs: 0,
    eosMs: 0,
    vadStopHangoverMs: 0,
    textReadyMs: 0,
    firstAudioByteMs: 0,
    firstAudioPlayedMs: 0,
    lastAudioPlayedMs: 0,
  };
}

export interface TurnMetricsTrackerOptions {
  readonly finalizeOnTtsEnd?: boolean;
}

export class TurnMetricsTracker {
  private readonly bus: PipelineBus;
  private readonly turns: Map<string, TurnTimestampState>;

  constructor(
    private readonly session: VoiceAgentSession,
    private readonly onEmit: (message: BrowserMetricsMessage) => void,
    persistedTurns?: Map<string, TurnTimestampState>,
    private readonly options: TurnMetricsTrackerOptions = {},
  ) {
    this.bus = session.bus;
    this.turns = persistedTurns ?? new Map();
  }

  wire(disposers: Array<() => void>): void {
    const onTurnLatency: VoiceAgentSessionEvents["turn_latency"] = (event) => {
      this.turnState(event.turnId).turnLatency = event;
    };
    this.session.on("turn_latency", onTurnLatency);
    disposers.push(() => this.session.off("turn_latency", onTurnLatency));

    disposers.push(
      this.bus.on("vad.speech_ended", (pkt) => {
        const ended = pkt as VadSpeechEndedPacket;
        const state = this.turnState(ended.contextId);
        if (state.speechEndMs === 0) state.speechEndMs = ended.timestampMs;
      }),
      this.bus.on("stt.result", (pkt) => {
        const result = pkt as SttResultPacket;
        const state = this.turnState(result.contextId);
        if (state.sttFinalMs === 0) state.sttFinalMs = result.timestampMs;
      }),
      this.bus.on("metric.conversation", (pkt) => {
        const metric = pkt as ConversationMetricPacket;
        if (metric.name === "vad.stop_hangover_ms") {
          const hangoverMs = Number(metric.value);
          if (Number.isNaN(hangoverMs)) return;
          const state = this.turnState(metric.contextId);
          if (state.vadStopHangoverMs === 0) state.vadStopHangoverMs = hangoverMs;
          return;
        }
        if (metric.name === "reasoner.retrieval_ms") {
          const retrievalMs = Number(metric.value);
          if (Number.isNaN(retrievalMs)) return;
          const state = this.turnState(metric.contextId);
          state.retrievalMs = (state.retrievalMs ?? 0) + retrievalMs;
          return;
        }
        if (metric.name === "stt.force_finalized") {
          this.turnState(metric.contextId).forceFinalized = true;
        }
      }),
      this.bus.on("eos.turn_complete", (pkt) => {
        const eos = pkt as EndOfSpeechPacket;
        const state = this.turnState(eos.contextId);
        if (state.eosMs === 0) state.eosMs = eos.timestampMs;
        if (state.endpointingOwner === undefined && eos.endpointingOwner !== undefined) {
          state.endpointingOwner = eos.endpointingOwner;
        }
        if (state.endpointingReason === undefined && eos.endpointingReason !== undefined) {
          state.endpointingReason = eos.endpointingReason;
        }
      }),
      this.bus.on<UserTurnCommittedPacket>("user.turn_committed", (pkt) => {
        const state = this.turnState(pkt.contextId);
        if (state.eosMs === 0 && state.firstAudioByteMs === 0) state.eosMs = pkt.timestampMs;
      }),
      this.bus.on<AssistantResponseStartedPacket>("assistant.response_started", (pkt) => {
        const state = this.turns.get(pkt.contextId);
        if (state && state.speechEndMs > 0 && state.eosMs === 0) state.eosMs = pkt.timestampMs;
      }),
      this.bus.on("llm.delta", (pkt) => {
        const delta = pkt as LlmDeltaPacket;
        if (delta.text.length === 0) return;
        const state = this.turnState(delta.contextId);
        if (state.textReadyMs === 0) state.textReadyMs = delta.timestampMs;
      }),
      this.bus.on("tts.audio", (pkt) => {
        const audio = pkt as TextToSpeechAudioPacket;
        const state = this.turnState(audio.contextId);
        if (state.firstAudioByteMs === 0) state.firstAudioByteMs = audio.timestampMs;
      }),
      this.bus.on("tts.playout_started", (pkt) => {
        const started = pkt as TextToSpeechPlayoutStartedPacket;
        const state = this.turns.get(started.contextId);
        if (!state) return;
        if (state.firstAudioPlayedMs === 0) {
          state.firstAudioPlayedMs = started.timestampMs;
        }
      }),
      this.bus.on("tts.playout_progress", (pkt) => {
        const progress = pkt as TextToSpeechPlayoutProgressPacket;
        const state = this.turns.get(progress.contextId);
        if (!state) return;
        if (state.firstAudioPlayedMs === 0) state.firstAudioPlayedMs = progress.timestampMs;
        if (progress.complete) {
          state.lastAudioPlayedMs = progress.timestampMs;
          this.finalizeTurn(progress.contextId, state);
        }
      }),
      this.bus.on("tts.end", (pkt) => {
        if (!this.options.finalizeOnTtsEnd) return;
        const end = pkt as TextToSpeechEndPacket;
        const state = this.turns.get(end.contextId);
        if (!state) return;
        if (state.firstAudioPlayedMs !== 0) return;
        this.finalizeTurn(end.contextId, state);
      }),
      this.bus.on("interrupt.tts", (pkt) => {
        this.turns.delete((pkt as InterruptTtsPacket).contextId);
      }),
    );
  }

  private finalizeTurn(turnId: string, state: TurnTimestampState): void {
    const message = buildBrowserMetricsMessage(turnId, state);
    if (message) {
      this.onEmit(message);
    } else {
      this.bus.push(Route.Background, {
        kind: "metric.conversation",
        contextId: turnId,
        timestampMs: Date.now(),
        name: "metrics.unmeasured_turn",
        value: "1",
      });
    }
    this.turns.delete(turnId);
  }

  private turnState(contextId: string): TurnTimestampState {
    let state = this.turns.get(contextId);
    if (!state) {
      state = emptyTurnState();
      this.turns.set(contextId, state);
    }
    return state;
  }
}
