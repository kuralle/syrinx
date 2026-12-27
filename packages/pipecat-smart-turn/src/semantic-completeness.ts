export type SemanticCompletenessLabel = "complete" | "incomplete" | "backchannel";

export interface SemanticCompletenessScore {
  readonly complete: boolean;
  readonly label: SemanticCompletenessLabel;
  readonly confidence: number;
}

export interface SemanticEndpointFusionConfig {
  readonly enabled: boolean;
  readonly finalizeDelayMs: number;
  readonly semanticShortcutDelayMs: number;
  readonly incompleteFallbackMs: number;
  readonly minSpeechMs?: number;
}

export interface EndpointFusionDecision {
  readonly release: boolean;
  readonly requestFinalize: boolean;
  readonly finalizeDelayMs: number;
  readonly deferReason?: "semantic_incomplete";
  readonly shortcutReason?: "semantic_complete";
}

const TRAILING_INCOMPLETE =
  /\b(and|but|or|so|because|if|when|while|although|though|since|unless|until|as|that|which|who|where|how|what|why|the|a|an|to|for|of|in|on|at|with|about|from|by|into|through|after|before|during|without|within|between|among|over|under|around|against|toward|towards|upon|like|than|not|please|just|also|then|well|um|uh|er|hmm|i|we|you|he|she|they|my|your|our|their|this|these|those)\s*$/i;

const UNFINISHED_REQUEST = /^(i need to know|i want to know|can you tell me)$/i;
const OPEN_ENDED_REQUEST = /^i was wondering if\b/i;

const BACKCHANNEL =
  /^(yeah|yes|yep|yup|uh-?huh|mm-?hmm|mhm|right|okay|ok|sure|got it|thank you|thanks|no|nope|nah)\.?$/i;

const TRAILING_OFF = /(\.{2,}|…)["')]*\s*$/;
const QUESTION_END = /\?["')]*\s*$/;
const SENTENCE_END = /[.!?]["')]*\s*$/;

export function scoreSemanticCompleteness(text: string): SemanticCompletenessScore {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (!normalized) {
    return { complete: false, label: "incomplete", confidence: 0 };
  }

  if (BACKCHANNEL.test(normalized)) {
    return { complete: true, label: "backchannel", confidence: 0.95 };
  }

  if (TRAILING_OFF.test(normalized)) {
    return { complete: false, label: "incomplete", confidence: 0.85 };
  }

  if (SENTENCE_END.test(normalized)) {
    return { complete: true, label: "complete", confidence: 0.9 };
  }

  if (TRAILING_INCOMPLETE.test(normalized) || UNFINISHED_REQUEST.test(normalized)) {
    return { complete: false, label: "incomplete", confidence: 0.85 };
  }

  if (OPEN_ENDED_REQUEST.test(normalized) || normalized.endsWith(",")) {
    return { complete: false, label: "incomplete", confidence: 0.75 };
  }

  const words = normalized.split(/\s+/);
  if (
    /^(what|where|when|why|how|who|which|is|are|do|does|did|can|could|would|will|should|have|has|had)\b/i.test(
      normalized,
    ) &&
    words.length >= 4
  ) {
    return { complete: true, label: "complete", confidence: 0.7 };
  }

  return { complete: true, label: "complete", confidence: 0.55 };
}

export function endsWithQuestion(text: string): boolean {
  return QUESTION_END.test(text);
}

export function fuseEndpointDecision(
  smartTurnComplete: boolean,
  semantic: SemanticCompletenessScore,
  speechMs: number,
  config: SemanticEndpointFusionConfig,
): EndpointFusionDecision {
  if (!config.enabled) {
    return {
      release: smartTurnComplete,
      requestFinalize: smartTurnComplete,
      finalizeDelayMs: config.finalizeDelayMs,
    };
  }

  if (smartTurnComplete && semantic.complete && speechMs >= (config.minSpeechMs ?? 0)) {
    return {
      release: true,
      requestFinalize: true,
      finalizeDelayMs: config.finalizeDelayMs,
    };
  }

  if (smartTurnComplete && !semantic.complete) {
    return {
      release: false,
      requestFinalize: false,
      finalizeDelayMs: config.finalizeDelayMs,
      deferReason: "semantic_incomplete",
    };
  }

  if (!smartTurnComplete && semantic.complete && semantic.confidence >= 0.85 && config.semanticShortcutDelayMs > 0) {
    return {
      release: true,
      requestFinalize: true,
      finalizeDelayMs: config.semanticShortcutDelayMs,
      shortcutReason: "semantic_complete",
    };
  }

  return {
    release: false,
    requestFinalize: !smartTurnComplete && semantic.complete,
    finalizeDelayMs: config.incompleteFallbackMs,
  };
}

export function latestTranscript(finalSegments: readonly string[], interimText: string): string {
  const finals = finalSegments.join(" ").replace(/\s+/g, " ").trim();
  const interim = interimText.trim();
  if (!interim) return finals;
  if (!finals) return interim;
  if (interim.startsWith(finals) || finals.startsWith(interim)) {
    return interim.length >= finals.length ? interim : finals;
  }
  return `${finals} ${interim}`.replace(/\s+/g, " ").trim();
}
