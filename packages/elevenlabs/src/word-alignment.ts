import type { TtsWordTimestamp } from "@kuralle-syrinx/core";

export interface CharacterAlignment {
  readonly chars: readonly string[];
  readonly charStartTimesMs: readonly number[];
  readonly charDurationsMs: readonly number[];
}

export function readCharacterAlignment(msg: Record<string, unknown>): CharacterAlignment | null {
  return parseAlignment(msg["normalizedAlignment"]) ?? parseAlignment(msg["alignment"]);
}

export class WordAligner {
  private offsetMs = 0;
  private audioMs = 0;
  private lastChunkEndMs = 0;
  private partial: { word: string; startMs: number; endMs: number } | null = null;

  noteAudio(durationMs: number): void {
    this.audioMs += durationMs;
  }

  push({ chars, charStartTimesMs, charDurationsMs }: CharacterAlignment): TtsWordTimestamp[] {
    const firstStartMs = charStartTimesMs[0];
    if (firstStartMs === undefined) return [];
    if (firstStartMs < this.lastChunkEndMs) {
      this.offsetMs = Math.max(this.offsetMs + this.lastChunkEndMs, this.audioMs);
    }

    const words: TtsWordTimestamp[] = [];
    chars.forEach((char, index) => {
      if (char.trim() === "") {
        words.push(...this.finish());
        return;
      }
      const startMs = this.offsetMs + charStartTimesMs[index]!;
      const endMs = startMs + charDurationsMs[index]!;
      this.partial = this.partial
        ? { word: this.partial.word + char, startMs: this.partial.startMs, endMs }
        : { word: char, startMs, endMs };
    });
    this.lastChunkEndMs = charStartTimesMs.at(-1)! + charDurationsMs.at(-1)!;
    return words;
  }

  finish(): TtsWordTimestamp[] {
    const word = this.partial;
    this.partial = null;
    return word ? [word] : [];
  }
}

function parseAlignment(value: unknown): CharacterAlignment | null {
  if (typeof value !== "object" || value === null) return null;
  const { chars, charStartTimesMs, charDurationsMs } = value as Record<string, unknown>;
  if (!isArrayOf(chars, "string") || !isArrayOf(charStartTimesMs, "number") || !isArrayOf(charDurationsMs, "number")) {
    return null;
  }
  if (chars.length === 0 || chars.length !== charStartTimesMs.length || chars.length !== charDurationsMs.length) {
    return null;
  }
  return { chars, charStartTimesMs, charDurationsMs } as CharacterAlignment;
}

function isArrayOf(value: unknown, type: "string" | "number"): value is readonly unknown[] {
  return Array.isArray(value) && value.every((item) => typeof item === type);
}
