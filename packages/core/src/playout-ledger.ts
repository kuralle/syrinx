import { computeHeardAssistantPrefix, type HeardPrefixPrecision } from "./heard-assistant-prefix.js";
import type { TtsWordTimestamp } from "./packets.js";
import type { Scheduler } from "./scheduler.js";
import { TtsPlayoutClock } from "./tts-playout-clock.js";
import { appendVoiceText } from "./voice-text.js";

const MAX_TRACKED_CONTEXTS = 64;

export type { HeardPrefixPrecision };

export interface HeardPrefixVerdict {
  readonly heard: string;
  readonly playedOutMs: number;
  readonly precision: HeardPrefixPrecision;
}

export class PlayoutLedger {
  readonly clock: TtsPlayoutClock;
  private readonly emittedTextByContext = new Map<string, string>();
  private readonly playedOutMsByContext = new Map<string, number>();
  private readonly wordTimestampsByContext = new Map<string, TtsWordTimestamp[]>();

  constructor(scheduler?: Scheduler) {
    this.clock = new TtsPlayoutClock(scheduler);
  }

  noteEmittedText(contextId: string, spokenText: string): void {
    this.track(this.emittedTextByContext, contextId, appendVoiceText(this.emittedText(contextId), spokenText));
  }

  emittedText(contextId: string): string {
    return this.emittedTextByContext.get(contextId) ?? "";
  }

  noteAudio(contextId: string, durationMs: number, nowMs: number): void {
    this.clock.noteAudio(contextId, durationMs, nowMs);
  }

  noteWordTimestamps(contextId: string, words: readonly TtsWordTimestamp[]): void {
    this.track(this.wordTimestampsByContext, contextId, [
      ...(this.wordTimestampsByContext.get(contextId) ?? []),
      ...words,
    ]);
  }

  noteProgress(contextId: string, complete: boolean, playedOutMs: number): void {
    this.clock.noteProgress(contextId, complete);
    this.track(this.playedOutMsByContext, contextId, playedOutMs);
  }

  scheduleRelease(contextId: string, nowMs: number): void {
    this.clock.scheduleRelease(contextId, nowMs);
  }

  commitBargeIn(contextId: string): HeardPrefixVerdict {
    const playedOutMs = this.playedOutMsByContext.get(contextId) ?? 0;
    const prefix = computeHeardAssistantPrefix({
      emittedText: this.emittedText(contextId),
      playedOutMs,
      wordTimestamps: this.wordTimestampsByContext.get(contextId) ?? [],
    });
    return { ...prefix, playedOutMs };
  }

  isAllHeard(contextId: string, { heard }: HeardPrefixVerdict): boolean {
    const words = (text: string): string => text.replace(/\s+/g, "");
    return words(heard) === words(this.emittedText(contextId));
  }

  clear(contextId: string): void {
    this.clock.release(contextId);
    this.emittedTextByContext.delete(contextId);
    this.playedOutMsByContext.delete(contextId);
    this.wordTimestampsByContext.delete(contextId);
  }

  clearAll(): void {
    this.clock.clear();
    this.emittedTextByContext.clear();
    this.playedOutMsByContext.clear();
    this.wordTimestampsByContext.clear();
  }

  private track<T>(records: Map<string, T>, contextId: string, value: T): void {
    if (!records.has(contextId) && records.size >= MAX_TRACKED_CONTEXTS) {
      const finished = [...records.keys()].find((id) => !this.clock.isActive(id));
      if (finished !== undefined) records.delete(finished);
    }
    records.set(contextId, value);
  }
}
