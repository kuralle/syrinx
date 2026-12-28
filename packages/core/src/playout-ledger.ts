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

interface SpokenReply {
  text: string;
  words: readonly TtsWordTimestamp[];
  audioMs: number;
  isSynthesized: boolean;
  playedOutMs: number;
}

export class PlayoutLedger {
  readonly clock: TtsPlayoutClock;
  private readonly replies = new Map<string, SpokenReply>();

  constructor(scheduler?: Scheduler) {
    this.clock = new TtsPlayoutClock(scheduler);
  }

  noteEmittedText(contextId: string, spokenText: string): void {
    const reply = this.reply(contextId);
    reply.text = appendVoiceText(reply.text, spokenText);
  }

  emittedText(contextId: string): string {
    return this.replies.get(contextId)?.text ?? "";
  }

  noteAudio(contextId: string, durationMs: number, nowMs: number): void {
    this.clock.noteAudio(contextId, durationMs, nowMs);
    this.reply(contextId).audioMs += durationMs;
  }

  noteSynthesisEnd(contextId: string): void {
    this.reply(contextId).isSynthesized = true;
  }

  noteWordTimestamps(contextId: string, words: readonly TtsWordTimestamp[]): void {
    const reply = this.reply(contextId);
    reply.words = [...reply.words, ...words];
  }

  noteProgress(contextId: string, complete: boolean, playedOutMs: number): void {
    this.clock.noteProgress(contextId, complete);
    this.reply(contextId).playedOutMs = playedOutMs;
  }

  scheduleRelease(contextId: string, nowMs: number): void {
    this.clock.scheduleRelease(contextId, nowMs);
  }

  commitBargeIn(contextId: string): HeardPrefixVerdict {
    const { text, words, audioMs, isSynthesized, playedOutMs } = this.replies.get(contextId) ?? unspoken();
    const prefix = computeHeardAssistantPrefix({
      emittedText: text,
      playedOutMs,
      wordTimestamps: words,
      audioMs,
      isSynthesized,
    });
    return { ...prefix, playedOutMs };
  }

  isAllHeard(contextId: string, { heard }: HeardPrefixVerdict): boolean {
    const words = (text: string): string => text.replace(/\s+/g, "");
    return words(heard) === words(this.emittedText(contextId));
  }

  clear(contextId: string): void {
    this.clock.release(contextId);
    this.replies.delete(contextId);
  }

  clearAll(): void {
    this.clock.clear();
    this.replies.clear();
  }

  private reply(contextId: string): SpokenReply {
    const known = this.replies.get(contextId);
    if (known) return known;
    if (this.replies.size >= MAX_TRACKED_CONTEXTS) {
      const finished = [...this.replies.keys()].find((id) => !this.clock.isActive(id));
      if (finished !== undefined) this.replies.delete(finished);
    }
    const reply = unspoken();
    this.replies.set(contextId, reply);
    return reply;
  }
}

function unspoken(): SpokenReply {
  return { text: "", words: [], audioMs: 0, isSynthesized: false, playedOutMs: 0 };
}
