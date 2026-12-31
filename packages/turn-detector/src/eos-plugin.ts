import {
  fuseEndpointDecision,
  latestTranscript,
  scoreSemanticCompleteness,
  type ScoreWords,
  type SemanticEndpointFusionConfig,
} from "./semantic-completeness.js";
import {
  Route,
  type EndOfSpeechPacket,
  type FinalizeSttPacket,
  type InterruptionDetectedPacket,
  type InterimEndOfSpeechPacket,
  type PipelineBus,
  type PluginConfig,
  type SttFinalizeStatusPacket,
  type SttInterimPacket,
  type SttResultPacket,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TextToSpeechPlayoutProgressPacket,
  type VadAudioPacket,
  type VadSpeechActivityPacket,
  type VadSpeechEndedPacket,
  type VadSpeechStartedPacket,
  type VoicePlugin,
} from "@kuralle-syrinx/core";
import { pcm16BytesToSamples } from "@kuralle-syrinx/core/audio";
import {
  DEFAULT_THRESHOLD,
  SAMPLE_RATE,
  assertSampleRate,
  readBoolean,
  readNonNegativeNumber,
  readProbability,
  type OpenTurnModel,
  type TurnModel,
} from "./turn-model.js";

const LOCK_RELEASE_GRACE_MS = 500;
const FLUSH_REPORT_GRACE_MS = 50;

interface TurnState {
  readonly contextId: string;
  speechMs: number;
  finalPackets: SttResultPacket[];
  finalSegments: string[];
  latestInterim: string;
  boundaryAnalyzed: boolean;
  soundComplete: boolean;
  semanticComplete: boolean;
  speechActive: boolean;
  finalized: boolean;
  finalizeTimer: ReturnType<typeof setTimeout> | null;
  sttQuietTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
  deferTimer: ReturnType<typeof setTimeout> | null;
  absoluteTimer: ReturnType<typeof setTimeout> | null;
  quietMs: number;
  earlyFlush: EarlyFlush | null;
  flush: "none" | "requested" | "pending" | "settled";
  heldCommit: CommitRule | null;
  waitingOut: boolean;
  capped: boolean;
}

type CommitRule = "if_finished" | "regardless";

type EarlyFlush = "declined" | "requested" | "answered";

export class TurnDetectorPlugin implements VoicePlugin {
  readonly endpointingCapability = { owner: "smart_turn" as const, supportsSpeculative: true };

  private bus: PipelineBus | null = null;
  private disposers: Array<() => void> = [];
  private turns = new Map<string, TurnState>();
  private finalizeDelayMs = 250;
  private sttQuietFallbackMs = 2500;
  private maxDelayMs = 2000;
  private incompleteFallbackMs = 2000;
  private semanticDeferFallbackMs = 1500;
  private minSpeechMs = 0;
  private earlyAnalysisMs = 0;
  private maxTurnDurationMs = 60000;
  private semanticEndpointingEnabled = true;
  private probabilityThreshold = DEFAULT_THRESHOLD;
  private model: TurnModel | null = null;
  private readonly lockedContextIds = new Set<string>();
  private readonly lockedContextsWithAssistantAudio = new Set<string>();
  private readonly lockedPlayout = new Map<
    string,
    { audioMs: number; firstAudioAtMs: number; timer: ReturnType<typeof setTimeout> | null }
  >();

  constructor(
    private readonly openModel: OpenTurnModel,
    private readonly scoreWords: ScoreWords = scoreSemanticCompleteness,
  ) {}

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    assertSampleRate(config);
    this.bus = bus;
    this.finalizeDelayMs = readNonNegativeNumber(config["finalize_delay_ms"], 250);
    this.sttQuietFallbackMs = readNonNegativeNumber(config["stt_quiet_fallback_ms"], 2500);
    this.maxDelayMs = readNonNegativeNumber(config["max_delay_ms"], 2000);
    this.incompleteFallbackMs = readNonNegativeNumber(config["incomplete_fallback_ms"], 2000);
    this.semanticDeferFallbackMs = readNonNegativeNumber(config["semantic_defer_fallback_ms"], 1500);
    this.minSpeechMs = readNonNegativeNumber(config["min_speech_ms"], 0);
    this.earlyAnalysisMs = readNonNegativeNumber(config["early_analysis_ms"], 0);
    this.maxTurnDurationMs = readNonNegativeNumber(config["max_turn_duration_ms"], 60000);
    this.semanticEndpointingEnabled = readBoolean(config["semantic_endpointing_enabled"], true);
    this.probabilityThreshold = readProbability(config["probability_threshold"], DEFAULT_THRESHOLD);
    this.model = this.openModel();

    this.disposers.push(
      bus.on("vad.audio", (pkt) => {
        this.handleAudio(pkt as VadAudioPacket);
      }),
      bus.on("vad.speech_activity", (pkt) => {
        const state = this.turns.get((pkt as VadSpeechActivityPacket).contextId);
        if (state) this.noteVoice(state);
      }),
      bus.on("stt.interim", (pkt) => {
        this.handleInterim(pkt as SttInterimPacket);
      }),
      bus.on("stt.result", (pkt) => {
        this.handleFinal(pkt as SttResultPacket);
      }),
      bus.on("stt.finalize_status", (pkt) => {
        this.handleFinalizeStatus(pkt as SttFinalizeStatusPacket);
      }),
      bus.on("vad.speech_started", (pkt) => {
        this.handleSpeechStarted(pkt as VadSpeechStartedPacket);
      }),
      bus.on("vad.speech_ended", (pkt) => {
        this.handleSpeechEnded(pkt as VadSpeechEndedPacket);
      }),
      bus.on("tts.audio", (pkt) => {
        this.handleTtsAudio(pkt as TextToSpeechAudioPacket);
      }),
      bus.on("tts.end", (pkt) => {
        this.handleTtsEnd(pkt as TextToSpeechEndPacket);
      }),
      bus.on("tts.playout_progress", (pkt) => {
        this.handleTtsPlayoutProgress(pkt as TextToSpeechPlayoutProgressPacket);
      }),
      bus.on("interrupt.detected", (pkt) => {
        this.releaseContextLock((pkt as InterruptionDetectedPacket).contextId);
      }),
    );
  }

  async close(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) {
      dispose();
    }
    for (const state of this.turns.values()) {
      clearTurnTimers(state);
      this.clearAbsoluteCap(state);
    }
    this.turns.clear();
    for (const playout of this.lockedPlayout.values()) {
      if (playout.timer) clearTimeout(playout.timer);
    }
    this.lockedPlayout.clear();
    this.lockedContextIds.clear();
    this.lockedContextsWithAssistantAudio.clear();
    this.model?.close();
    this.model = null;
    this.bus = null;
  }

  private handleAudio(pkt: VadAudioPacket): void {
    if (pkt.audio.byteLength % 2 !== 0) return;
    const samples = pcm16BytesToSamples(pkt.audio);
    const score = this.model?.hear(samples) ?? null;
    if (this.lockedContextIds.has(pkt.contextId)) return;
    const state = this.stateFor(pkt.contextId);
    const frameMs = (samples.length / SAMPLE_RATE) * 1000;
    if (state.speechActive) {
      state.speechMs += frameMs;
      state.quietMs += frameMs;
    }
    if (this.earlyAnalysisMs > 0 && !state.earlyFlush && state.speechActive && state.quietMs >= this.earlyAnalysisMs) {
      this.flushEarly(state);
    }
    if (score !== null && score > this.probabilityThreshold && state.waitingOut && !state.soundComplete) {
      this.hearFinishDuringSilence(state);
    }
  }

  private hearFinishDuringSilence(state: TurnState): void {
    state.soundComplete = true;
    this.requestFlush(state);
    if (state.finalPackets.length > 0 && state.speechMs >= this.minSpeechMs && this.soundsFinished(state)) {
      this.scheduleFinalize(state, this.finalizeDelayMs);
    }
  }

  private soundsOver(): boolean {
    return (this.model?.score() ?? 0) > this.probabilityThreshold;
  }

  private noteVoice(state: TurnState): void {
    if (state.capped) return;
    state.quietMs = 0;
    state.earlyFlush = null;
    state.flush = "none";
  }

  private flushEarly(state: TurnState): void {
    state.earlyFlush = this.soundsOver() ? "requested" : "declined";
    if (state.earlyFlush === "requested") this.requestFlush(state);
  }

  private handleInterim(pkt: SttInterimPacket): void {
    if (this.lockedContextIds.has(pkt.contextId)) return;
    if (!pkt.text.trim()) return;
    const state = this.stateFor(pkt.contextId);
    this.scheduleAbsoluteCap(state);
    state.latestInterim = pkt.text.trim();
    if (state.sttQuietTimer) this.armSttQuietFallback(state);
    this.bus?.push(Route.Main, {
      kind: "eos.interim",
      contextId: pkt.contextId,
      timestampMs: Date.now(),
      text: latestTranscript(state.finalSegments, state.latestInterim),
    } satisfies InterimEndOfSpeechPacket);
  }

  private handleFinal(pkt: SttResultPacket): void {
    if (this.lockedContextIds.has(pkt.contextId)) return;
    if (!pkt.text.trim()) return;
    const state = this.stateFor(pkt.contextId);
    this.scheduleAbsoluteCap(state);
    appendFinalPacket(state, pkt);
    state.latestInterim = "";
    if (state.flush !== "pending" && state.earlyFlush === "requested") state.earlyFlush = "answered";
    if (state.capped) {
      if (state.absoluteTimer === null) this.finalize(state);
      return;
    }

    const transcript = latestTranscript(state.finalSegments, state.latestInterim);
    const semantic = this.scoreWords(transcript);
    state.semanticComplete = semantic.complete;

    if (state.soundComplete && state.semanticComplete && state.speechMs >= this.minSpeechMs) {
      this.scheduleFinalize(state, this.finalizeDelayMs);
      return;
    }
    if (state.boundaryAnalyzed && state.soundComplete && !state.semanticComplete) {
      this.scheduleSemanticDefer(state);
      return;
    }
    if (state.boundaryAnalyzed) {
      this.scheduleIncompleteFallback(state);
      return;
    }
    if (state.speechActive) {
      this.armSttQuietFallback(state);
      return;
    }
    this.scheduleMaxFinalize(state);
  }

  private handleFinalizeStatus(pkt: SttFinalizeStatusPacket): void {
    const state = this.turns.get(pkt.contextId);
    if (!state) return;
    if (pkt.status === "pending") {
      if (state.flush === "requested") state.flush = "pending";
      return;
    }
    if (state.flush === "pending") {
      state.flush = "settled";
      if (state.earlyFlush === "requested") state.earlyFlush = "answered";
      if (state.capped) this.finalize(state);
    }
    const readyEarly =
      state.earlyFlush === "answered" &&
      state.boundaryAnalyzed &&
      state.soundComplete &&
      state.semanticComplete &&
      state.speechMs >= this.minSpeechMs;
    const rule = state.heldCommit ?? (readyEarly ? "if_finished" : null);
    if (rule) this.commit(state, rule);
  }

  private handleSpeechStarted(pkt: VadSpeechStartedPacket): void {
    if (this.lockedContextIds.has(pkt.contextId)) return;
    const state = this.stateFor(pkt.contextId);
    if (state.capped) return;
    this.scheduleAbsoluteCap(state);
    const startsTurn = !state.boundaryAnalyzed && state.finalPackets.length === 0;
    if (state.sttQuietTimer) {
      clearTimeout(state.sttQuietTimer);
      state.sttQuietTimer = null;
    }
    if (startsTurn) state.speechMs = 0;
    state.boundaryAnalyzed = false;
    state.soundComplete = false;
    state.semanticComplete = false;
    state.speechActive = true;
    this.noteVoice(state);
    state.latestInterim = "";
    clearTurnTimers(state);
  }

  private handleSpeechEnded(pkt: VadSpeechEndedPacket): void {
    if (this.lockedContextIds.has(pkt.contextId)) return;
    const state = this.stateFor(pkt.contextId);
    if (state.capped) return;
    if (state.sttQuietTimer) {
      clearTimeout(state.sttQuietTimer);
      state.sttQuietTimer = null;
    }
    this.analyzeBoundary(state);
  }

  private analyzeBoundary(state: TurnState): void {
    state.speechActive = false;
    state.boundaryAnalyzed = true;
    state.soundComplete = this.soundsOver();

    const transcript = latestTranscript(state.finalSegments, state.latestInterim);
    const semantic = transcript.trim()
      ? this.scoreWords(transcript)
      : { complete: state.soundComplete, label: "complete" as const, confidence: 0 };
    state.semanticComplete = semantic.complete;

    const fusion = transcript.trim()
      ? fuseEndpointDecision(state.soundComplete, semantic, state.speechMs, this.fusionConfig())
      : {
          release: state.soundComplete && state.speechMs >= this.minSpeechMs,
          requestFinalize: state.soundComplete && state.speechMs >= this.minSpeechMs,
          finalizeDelayMs: this.finalizeDelayMs,
        };

    if (state.maxTimer) {
      clearTimeout(state.maxTimer);
      state.maxTimer = null;
    }

    if (fusion.deferReason) {
      this.requestFlush(state);
      this.scheduleSemanticDefer(state);
      return;
    }

    if (!fusion.release) {
      if (fusion.requestFinalize) this.requestFlush(state);
      this.scheduleIncompleteFallback(state);
      return;
    }

    if (fusion.requestFinalize) this.requestFlush(state);
    if (state.finalPackets.length > 0) {
      this.scheduleFinalize(state, fusion.finalizeDelayMs);
    }
  }

  private stateFor(contextId: string): TurnState {
    const existing = this.turns.get(contextId);
    if (existing) return existing;

    const state: TurnState = {
      contextId,
      speechMs: 0,
      finalPackets: [],
      finalSegments: [],
      latestInterim: "",
      boundaryAnalyzed: false,
      soundComplete: false,
      semanticComplete: false,
      speechActive: false,
      finalized: false,
      finalizeTimer: null,
      sttQuietTimer: null,
      maxTimer: null,
      deferTimer: null,
      absoluteTimer: null,
      quietMs: 0,
      earlyFlush: null,
      flush: "none",
      heldCommit: null,
      waitingOut: false,
      capped: false,
    };
    this.turns.set(contextId, state);
    return state;
  }

  private scheduleAbsoluteCap(state: TurnState): void {
    if (state.finalized || state.capped || state.absoluteTimer || this.maxTurnDurationMs <= 0) return;
    state.absoluteTimer = setTimeout(() => {
      state.absoluteTimer = null;
      this.onAbsoluteCap(state);
    }, this.maxTurnDurationMs);
  }

  private clearAbsoluteCap(state: TurnState): void {
    if (state.absoluteTimer) clearTimeout(state.absoluteTimer);
    state.absoluteTimer = null;
  }

  private onAbsoluteCap(state: TurnState): void {
    if (state.finalized) return;
    const transcript = latestTranscript(state.finalSegments, state.latestInterim);
    if (!transcript.trim() && state.finalPackets.length === 0) {
      clearTurnTimers(state);
      this.clearAbsoluteCap(state);
      this.turns.delete(state.contextId);
      return;
    }
    clearTurnTimers(state);
    state.capped = true;
    state.flush = "none";
    this.requestFlush(state);
    state.absoluteTimer = setTimeout(() => {
      state.absoluteTimer = null;
      if (state.flush !== "pending") {
        this.finalize(state);
        return;
      }
      state.absoluteTimer = setTimeout(() => {
        state.absoluteTimer = null;
        this.finalize(state);
      }, this.maxDelayMs);
    }, FLUSH_REPORT_GRACE_MS);
  }

  private scheduleFinalize(state: TurnState, delayMs: number): void {
    if (state.earlyFlush === "answered") {
      this.commit(state, "if_finished");
      return;
    }
    if (state.waitingOut) this.cancelCommitTimer(state);
    if (state.finalized || commitScheduled(state)) return;
    this.commitAfter(state, delayMs, "if_finished");
  }

  private commitAfter(state: TurnState, delayMs: number, rule: CommitRule): void {
    state.finalizeTimer = setTimeout(() => {
      state.finalizeTimer = null;
      this.commitOnceFlushed(state, rule);
    }, delayMs);
  }

  private commitOnceFlushed(state: TurnState, rule: CommitRule): void {
    if (state.flush !== "pending") {
      this.commit(state, rule);
      return;
    }
    this.cancelCommitTimer(state);
    state.heldCommit = rule;
    if (this.maxDelayMs <= 0) return;
    state.finalizeTimer = setTimeout(() => {
      state.finalizeTimer = null;
      this.commit(state, rule);
    }, this.maxDelayMs);
  }

  private commit(state: TurnState, rule: CommitRule): void {
    if (rule === "regardless" || this.soundsFinished(state)) {
      this.finalize(state);
      return;
    }
    this.cancelCommitTimer(state);
    state.heldCommit = null;
    state.semanticComplete = false;
    if (state.soundComplete) this.scheduleSemanticDefer(state);
    else this.scheduleIncompleteFallback(state);
  }

  private soundsFinished(state: TurnState): boolean {
    if (!this.semanticEndpointingEnabled) return true;
    return this.scoreWords(latestTranscript(state.finalSegments, state.latestInterim)).complete;
  }

  private flushThenCommit(state: TurnState): void {
    state.soundComplete = true;
    const alreadyFlushed = state.flush !== "none";
    this.requestFlush(state);
    if (state.finalPackets.length === 0) return;
    if (alreadyFlushed) this.commitOnceFlushed(state, "regardless");
    else this.commitAfter(state, FLUSH_REPORT_GRACE_MS, "regardless");
  }

  private scheduleIncompleteFallback(state: TurnState): void {
    if (state.finalized || commitScheduled(state)) return;
    state.waitingOut = true;
    state.finalizeTimer = setTimeout(() => {
      state.finalizeTimer = null;
      state.waitingOut = false;
      this.flushThenCommit(state);
    }, this.incompleteFallbackMs);
  }

  private cancelCommitTimer(state: TurnState): void {
    if (state.finalizeTimer) clearTimeout(state.finalizeTimer);
    state.finalizeTimer = null;
    state.waitingOut = false;
  }

  private scheduleSemanticDefer(state: TurnState): void {
    if (state.finalized || state.deferTimer) return;
    state.deferTimer = setTimeout(() => {
      state.deferTimer = null;
      if (state.finalized || state.speechActive || commitScheduled(state)) return;
      this.flushThenCommit(state);
    }, this.semanticDeferFallbackMs);
  }

  private fusionConfig(): SemanticEndpointFusionConfig {
    return {
      enabled: this.semanticEndpointingEnabled,
      finalizeDelayMs: this.finalizeDelayMs,
      incompleteFallbackMs: this.incompleteFallbackMs,
      minSpeechMs: this.minSpeechMs,
    };
  }

  private armSttQuietFallback(state: TurnState): void {
    if (this.sttQuietFallbackMs <= 0 || state.finalized) return;
    if (state.sttQuietTimer) clearTimeout(state.sttQuietTimer);
    state.sttQuietTimer = setTimeout(() => {
      state.sttQuietTimer = null;
      if (state.finalized || !state.speechActive || state.finalPackets.length === 0) return;
      this.bus?.push(Route.Main, {
        kind: "metric.conversation",
        contextId: state.contextId,
        timestampMs: Date.now(),
        name: "eos.stt_quiet_fallback",
        value: String(this.sttQuietFallbackMs),
      });
      this.analyzeBoundary(state);
    }, this.sttQuietFallbackMs);
  }

  private scheduleMaxFinalize(state: TurnState): void {
    if (state.finalized || state.maxTimer || this.maxDelayMs <= 0) return;
    state.maxTimer = setTimeout(() => {
      state.maxTimer = null;
      this.commitOnceFlushed(state, "regardless");
    }, this.maxDelayMs);
  }

  private handleTtsAudio(pkt: TextToSpeechAudioPacket): void {
    if (!this.lockedContextIds.has(pkt.contextId)) return;
    this.lockedContextsWithAssistantAudio.add(pkt.contextId);
    const sampleRate = pkt.sampleRateHz > 0 ? pkt.sampleRateHz : SAMPLE_RATE;
    const chunkMs = (pkt.audio.byteLength / 2 / sampleRate) * 1000;
    const existing = this.lockedPlayout.get(pkt.contextId);
    if (existing) {
      existing.audioMs += chunkMs;
    } else {
      this.lockedPlayout.set(pkt.contextId, {
        audioMs: chunkMs,
        firstAudioAtMs: Date.now(),
        timer: null,
      });
    }
  }

  private handleTtsEnd(pkt: TextToSpeechEndPacket): void {
    if (!this.lockedContextsWithAssistantAudio.has(pkt.contextId)) {
      this.releaseContextLock(pkt.contextId);
      return;
    }
    const contextId = pkt.contextId;
    const playout = this.lockedPlayout.get(contextId);
    const remainingMs = playout
      ? Math.max(0, playout.firstAudioAtMs + playout.audioMs - Date.now())
      : 0;
    const timer = setTimeout(() => this.releaseContextLock(contextId), remainingMs + LOCK_RELEASE_GRACE_MS);
    if (playout) {
      if (playout.timer) clearTimeout(playout.timer);
      playout.timer = timer;
    } else {
      this.lockedPlayout.set(contextId, { audioMs: 0, firstAudioAtMs: Date.now(), timer });
    }
  }

  private handleTtsPlayoutProgress(pkt: TextToSpeechPlayoutProgressPacket): void {
    if (pkt.complete) this.releaseContextLock(pkt.contextId);
  }

  private releaseContextLock(contextId: string): void {
    this.lockedContextIds.delete(contextId);
    this.lockedContextsWithAssistantAudio.delete(contextId);
    const playout = this.lockedPlayout.get(contextId);
    if (playout?.timer) clearTimeout(playout.timer);
    this.lockedPlayout.delete(contextId);
  }

  private finalize(state: TurnState): void {
    const text = state.finalSegments.join(" ").replace(/\s+/g, " ").trim();
    if (state.finalized || state.finalPackets.length === 0 || !text) return;
    state.finalized = true;
    this.lockedContextIds.add(state.contextId);
    clearTurnTimers(state);
    this.clearAbsoluteCap(state);
    this.bus?.push(Route.Main, {
      kind: "eos.turn_complete",
      contextId: state.contextId,
      timestampMs: Date.now(),
      text,
      transcripts: state.finalPackets,
      endpointingOwner: "smart_turn",
      endpointingReason: "end_of_speech",
    } satisfies EndOfSpeechPacket);
    this.turns.delete(state.contextId);
  }

  private requestFlush(state: TurnState): void {
    if (state.flush !== "none") return;
    state.flush = "requested";
    this.bus?.push(Route.Critical, {
      kind: "stt.finalize",
      contextId: state.contextId,
      timestampMs: Date.now(),
    } satisfies FinalizeSttPacket);
  }
}

function appendFinalPacket(state: TurnState, packet: SttResultPacket): void {
  const text = packet.text.trim();
  if (state.finalSegments.at(-1) === text) return;
  state.finalSegments.push(text);
  state.finalPackets.push(packet);
}

function commitScheduled(state: TurnState): boolean {
  return state.finalizeTimer !== null || state.heldCommit !== null;
}

function clearTurnTimers(state: TurnState): void {
  if (state.finalizeTimer) clearTimeout(state.finalizeTimer);
  if (state.sttQuietTimer) clearTimeout(state.sttQuietTimer);
  if (state.maxTimer) clearTimeout(state.maxTimer);
  if (state.deferTimer) clearTimeout(state.deferTimer);
  state.finalizeTimer = null;
  state.heldCommit = null;
  state.waitingOut = false;
  state.sttQuietTimer = null;
  state.maxTimer = null;
  state.deferTimer = null;
}
