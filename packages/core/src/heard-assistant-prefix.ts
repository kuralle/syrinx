import type { TtsWordTimestamp } from "./packets.js";

export const HEARD_PREFIX_ESTIMATED_METRIC = "heard_prefix.estimated";
export const HEARD_PREFIX_PRECISION_METRIC = "heard_prefix.precision";
export const HEARD_PREFIX_CHARS_PER_SECOND = 15;
const CHARS_TO_SAY_A_DIGIT = 5;

export type HeardPrefixPrecision = "exact" | "bounded" | "estimated" | "unavailable";

export interface HeardAssistantPrefix {
  readonly heard: string;
  readonly precision: HeardPrefixPrecision;
}

export function computeHeardAssistantPrefix(params: {
  readonly emittedText: string;
  readonly playedOutMs: number;
  readonly wordTimestamps: readonly TtsWordTimestamp[];
  readonly audioMs?: number;
  readonly isSynthesized?: boolean;
}): HeardAssistantPrefix {
  const emitted = params.emittedText.trim();
  const { playedOutMs, wordTimestamps: words, audioMs = 0, isSynthesized = false } = params;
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
  const charsToSay = [...emitted].reduce((total, char) => total + charsToSayOne(char), 0);
  const usualMs = (charsToSay / HEARD_PREFIX_CHARS_PER_SECOND) * 1000;
  const replyMs = isSynthesized && audioMs > 0 ? audioMs : Math.max(audioMs, usualMs);
  return {
    heard: truncateAtWordBoundary(emitted, charsSaid(emitted, (playedOutMs / replyMs) * charsToSay)),
    precision: "estimated",
  };
}

function charsToSayOne(char: string): number {
  return /\p{Nd}/u.test(char) ? CHARS_TO_SAY_A_DIGIT : 1;
}

function charsSaid(text: string, budget: number): number {
  let said = 0;
  let spent = 0;
  for (const char of text) {
    spent += charsToSayOne(char);
    if (spent > budget) break;
    said += char.length;
  }
  return said;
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
