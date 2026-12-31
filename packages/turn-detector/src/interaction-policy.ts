import {
  confidenceToWaitMs,
  type InteractionDecision,
  type InteractionObservation,
  type LifecycleInteractionPolicy,
  type PluginConfig,
} from "@kuralle-syrinx/core";

import {
  fuseEndpointDecision,
  latestTranscript,
  scoreSemanticCompleteness,
  type ScoreWords,
  type SemanticEndpointFusionConfig,
} from "./semantic-completeness.js";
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

interface TurnState {
  readonly contextId: string;
  speechMs: number;
  finalSegments: string[];
  latestInterim: string;
  speechActive: boolean;
  boundaryAnalyzed: boolean;
  probability: number;
  decision: "none" | "if_finished" | "regardless";
  pendingDecisions: InteractionDecision[];
  fallbackTimer: ReturnType<typeof setTimeout> | null;
}

export interface TurnDetectorInteractionPolicyConfig {
  readonly probability_threshold?: number;
  readonly semantic_endpointing_enabled?: boolean;
  readonly finalize_delay_ms?: number;
  readonly incomplete_fallback_ms?: number;
  readonly semantic_defer_fallback_ms?: number;
  readonly min_speech_ms?: number;
}

export class TurnDetectorInteractionPolicy implements LifecycleInteractionPolicy {
  readonly observesAudioFrames = true;
  private readonly states = new Map<string, TurnState>();
  private probabilityThreshold = DEFAULT_THRESHOLD;
  private semanticEndpointingEnabled = true;
  private finalizeDelayMs = 250;
  private incompleteFallbackMs = 2000;
  private semanticDeferFallbackMs = 1500;
  private minSpeechMs = 0;
  private model: TurnModel | null = null;

  constructor(
    private readonly openModel: OpenTurnModel,
    private readonly scoreWords: ScoreWords = scoreSemanticCompleteness,
  ) {}

  async initialize(config: PluginConfig = {}): Promise<void> {
    assertSampleRate(config);
    this.probabilityThreshold = readProbability(config["probability_threshold"], DEFAULT_THRESHOLD);
    this.semanticEndpointingEnabled = readBoolean(config["semantic_endpointing_enabled"], true);
    this.finalizeDelayMs = readNonNegativeNumber(config["finalize_delay_ms"], 250);
    this.incompleteFallbackMs = readNonNegativeNumber(config["incomplete_fallback_ms"], 2000);
    this.semanticDeferFallbackMs = readNonNegativeNumber(config["semantic_defer_fallback_ms"], 1500);
    this.minSpeechMs = readNonNegativeNumber(config["min_speech_ms"], 0);
    this.model = this.openModel();
  }

  observe(observation: InteractionObservation): readonly InteractionDecision[] {
    const state = this.stateFor(observation.contextId);
    switch (observation.kind) {
      case "audio_frame":
        this.hearAudio(state, observation.audio, observation.sampleRateHz);
        break;
      case "stt_partial":
        if (observation.text.trim()) state.latestInterim = observation.text.trim();
        this.evaluateBoundary(state);
        break;
      case "stt_final": {
        const text = observation.text.trim();
        if (text && state.finalSegments.at(-1) !== text) state.finalSegments.push(text);
        state.latestInterim = "";
        this.evaluateBoundary(state);
        break;
      }
      case "vad_speech_started":
        this.beginSpeech(state);
        break;
      case "vad_speech_ended":
        state.speechActive = false;
        this.analyzeBoundary(state);
        break;
      default:
        break;
    }
    return this.drainDecisions(state);
  }

  reset(contextId: string): void {
    const state = this.states.get(contextId);
    if (!state) return;
    this.clearFallback(state);
    this.states.delete(contextId);
  }

  async close(): Promise<void> {
    for (const contextId of [...this.states.keys()]) this.reset(contextId);
    this.model?.close();
    this.model = null;
  }

  private stateFor(contextId: string): TurnState {
    const existing = this.states.get(contextId);
    if (existing) return existing;
    const state: TurnState = {
      contextId,
      speechMs: 0,
      finalSegments: [],
      latestInterim: "",
      speechActive: false,
      boundaryAnalyzed: false,
      probability: 0,
      decision: "none",
      pendingDecisions: [],
      fallbackTimer: null,
    };
    this.states.set(contextId, state);
    return state;
  }

  private beginSpeech(state: TurnState): void {
    this.clearFallback(state);
    state.speechMs = 0;
    state.finalSegments = [];
    state.latestInterim = "";
    state.speechActive = true;
    state.boundaryAnalyzed = false;
    state.probability = 0;
    state.decision = "none";
    state.pendingDecisions = [];
  }

  private hearAudio(state: TurnState, audio: Int16Array | undefined, sampleRateHz = SAMPLE_RATE): void {
    if (!audio?.length) return;
    if (state.speechActive && sampleRateHz > 0) {
      state.speechMs += (audio.length / sampleRateHz) * 1000;
    }
    const score = this.model?.hear(audio) ?? null;
    if (score === null || score <= this.probabilityThreshold || state.probability > this.probabilityThreshold) return;
    if (!state.boundaryAnalyzed || state.speechActive) return;
    state.probability = score;
    this.evaluateBoundary(state);
  }

  private analyzeBoundary(state: TurnState): void {
    if (!this.model || state.decision !== "none") return;
    state.probability = this.model.score();
    state.boundaryAnalyzed = true;
    this.evaluateBoundary(state);
  }

  private evaluateBoundary(state: TurnState): void {
    if (!state.boundaryAnalyzed || state.speechActive || state.decision === "regardless") return;
    const soundComplete = state.probability > this.probabilityThreshold;
    const transcript = latestTranscript(state.finalSegments, state.latestInterim);
    if (!transcript) {
      if (soundComplete && state.speechMs >= this.minSpeechMs) {
        this.issueTakeTurn(state, state.probability);
      } else {
        this.scheduleFallback(state, this.incompleteFallbackMs);
      }
      return;
    }

    const semantic = this.scoreWords(transcript);
    const fusion = fuseEndpointDecision(soundComplete, semantic, state.speechMs, this.fusionConfig());
    if (fusion.release) {
      if (state.decision !== "none") return;
      const confidence = soundComplete ? Math.max(state.probability, semantic.confidence) : semantic.confidence;
      this.issueTakeTurn(state, confidence);
      return;
    }

    state.decision = "none";
    state.pendingDecisions = state.pendingDecisions.filter((decision) => decision.kind !== "take_turn");
    if (!state.pendingDecisions.some((decision) => decision.kind === "hold")) {
      state.pendingDecisions.push({ kind: "hold" });
    }
    this.scheduleFallback(
      state,
      fusion.deferReason ? this.semanticDeferFallbackMs : fusion.finalizeDelayMs,
    );
  }

  private issueTakeTurn(state: TurnState, confidence: number): void {
    if (state.decision !== "none") return;
    this.clearFallback(state);
    state.decision = "if_finished";
    state.pendingDecisions.push({
      kind: "take_turn",
      confidence,
      waitMs: confidenceToWaitMs(confidence),
    });
  }

  private scheduleFallback(state: TurnState, delayMs: number): void {
    if (state.fallbackTimer || state.decision !== "none") return;
    state.fallbackTimer = setTimeout(() => {
      state.fallbackTimer = null;
      if (!this.model || state.speechActive || state.decision !== "none" || !this.states.has(state.contextId)) return;
      state.decision = "regardless";
      state.pendingDecisions.push({ kind: "take_turn", confidence: 0, waitMs: 0 });
    }, delayMs);
  }

  private clearFallback(state: TurnState): void {
    if (!state.fallbackTimer) return;
    clearTimeout(state.fallbackTimer);
    state.fallbackTimer = null;
  }

  private drainDecisions(state: TurnState): readonly InteractionDecision[] {
    if (state.pendingDecisions.length === 0) return [];
    return state.pendingDecisions.splice(0);
  }

  private fusionConfig(): SemanticEndpointFusionConfig {
    return {
      enabled: this.semanticEndpointingEnabled,
      finalizeDelayMs: this.finalizeDelayMs,
      incompleteFallbackMs: this.incompleteFallbackMs,
      minSpeechMs: this.minSpeechMs,
    };
  }
}
