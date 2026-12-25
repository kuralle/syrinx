import type { TtsWordTimestamp } from "./packets.js";

export const HEARD_PREFIX_ESTIMATED_METRIC = "heard_prefix.estimated";
export const HEARD_PREFIX_PRECISION_METRIC = "heard_prefix.precision";
export const HEARD_PREFIX_CHARS_PER_SECOND = 15;

export type HeardPrefixPrecision = "exact" | "bounded" | "estimated" | "unavailable";

export interface HeardAssistantPrefix {
  readonly heard: string;
  readonly precision: HeardPrefixPrecision;
}

export function computeHeardAssistantPrefix(params: {
  readonly emittedText: string;
  readonly playedOutMs: number;
  readonly wordTimestamps: readonly TtsWordTimestamp[];
}): HeardAssistantPrefix {
  const emitted = params.emittedText.trim();
  const { playedOutMs, wordTimestamps: words } = params;
  if (playedOutMs <= 0) return { heard: "", precision: "unavailable" };

  const lastWord = words.at(-1);
  if (lastWord) {
    const covered = lastWord.endMs >= playedOutMs || words.length >= countWords(emitted);
    return {
      heard: words.filter((word) => word.endMs <= playedOutMs).map((word) => word.word).join(" "),
      precision: covered ? "exact" : "bounded",
    };
  }

  if (emitted.length === 0) return { heard: "", precision: "unavailable" };
  return {
    heard: truncateAtWordBoundary(emitted, Math.floor((playedOutMs / 1000) * HEARD_PREFIX_CHARS_PER_SECOND)),
    precision: "estimated",
  };
}

export function truncateAtWordBoundary(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const trimmed = text.trim();
  if (maxChars >= trimmed.length) return trimmed;

  let cut = maxChars;
  if (trimmed[cut] !== " " && trimmed[cut - 1] !== " ") {
    const lastSpace = trimmed.lastIndexOf(" ", cut - 1);
    cut = lastSpace === -1 ? 0 : lastSpace;
  }
  return trimmed.slice(0, cut).trim();
}

function countWords(text: string): number {
  return text === "" ? 0 : text.split(/\s+/).length;
}
