import { pcm16SamplesToBytes, pcm16ToWav } from "@kuralle-syrinx/core/audio";
import type { SyrinxStudioMessage } from "./index.js";

export interface TurnAudioRecorderOptions {
  readonly maxTurns?: number;
  readonly preRollMs?: number;
  readonly maxTurnMs?: number;
}

export const DEFAULT_RECORDER_OPTIONS: Required<TurnAudioRecorderOptions> = {
  maxTurns: 10,
  preRollMs: 300,
  maxTurnMs: 60_000,
};

export interface RecordedTurnAudio {
  readonly turnId: string;
  readonly sampleRateHz: number;
  readonly durationMs: number;
  readonly byteLength: number;
  readonly truncated: boolean;
}

const DEFAULT_SAMPLE_RATE_HZ = 16_000;

export function encodeWav(samples: Int16Array, sampleRateHz: number): Uint8Array {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz <= 0) {
    throw new Error(`encodeWav: invalid sampleRateHz ${String(sampleRateHz)}`);
  }
  return pcm16ToWav(pcm16SamplesToBytes(samples), sampleRateHz, 1);
}

interface OpenSegment {
  samples: Int16Array[];
  length: number;
  truncated: boolean;
}

export class TurnAudioRecorder {
  private readonly options: Required<TurnAudioRecorderOptions>;
  private sampleRateHz = DEFAULT_SAMPLE_RATE_HZ;
  private preRoll: Int16Array[] = [];
  private preRollLength = 0;
  private open: OpenSegment | undefined;
  private pending: { samples: Int16Array; truncated: boolean } | undefined;
  private readonly turns = new Map<string, { samples: Int16Array; truncated: boolean }>();

  constructor(options: TurnAudioRecorderOptions = {}) {
    this.options = { ...DEFAULT_RECORDER_OPTIONS, ...options };
  }

  pushFrame(frame: Int16Array): void {
    if (frame.length === 0) return;
    if (this.open) {
      const cap = Math.floor((this.options.maxTurnMs / 1000) * this.sampleRateHz);
      if (this.open.length >= cap) {
        this.open.truncated = true;
        return;
      }
      this.open.samples.push(frame);
      this.open.length += frame.length;
      return;
    }
    this.preRoll.push(frame);
    this.preRollLength += frame.length;
    const keep = Math.floor((this.options.preRollMs / 1000) * this.sampleRateHz);
    while (this.preRollLength - (this.preRoll[0]?.length ?? 0) >= keep && this.preRoll.length > 1) {
      this.preRollLength -= this.preRoll.shift()?.length ?? 0;
    }
  }

  onMessage(message: SyrinxStudioMessage | { readonly type: string; readonly [k: string]: unknown }): void {
    const type = message.type;
    if (type === "ready") {
      const rate = (message as { audio?: { inputSampleRateHz?: unknown } }).audio?.inputSampleRateHz;
      if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) this.sampleRateHz = rate;
      return;
    }
    const turnId = typeof (message as { turnId?: unknown }).turnId === "string"
      ? (message as { turnId: string }).turnId
      : undefined;

    if (type === "speech_started") {
      this.open = { samples: [...this.preRoll], length: this.preRollLength, truncated: false };
      this.preRoll = [];
      this.preRollLength = 0;
      if (turnId !== undefined) this.attributeOnSeal = turnId;
      return;
    }

    if (type === "speech_ended" || type === "stt_output" || type === "turn_complete") {
      this.seal(turnId);
      return;
    }
  }

  private attributeOnSeal: string | undefined;

  private seal(turnId: string | undefined): void {
    if (this.open) {
      const merged = new Int16Array(this.open.length);
      let offset = 0;
      for (const chunk of this.open.samples) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      this.pending = { samples: merged, truncated: this.open.truncated };
      this.open = undefined;
    }
    if (!this.pending) return;
    const id = turnId ?? this.attributeOnSeal;
    if (id === undefined) return;
    this.attributeOnSeal = undefined;
    this.turns.set(id, this.pending);
    this.pending = undefined;
    while (this.turns.size > this.options.maxTurns) {
      const oldest = this.turns.keys().next().value;
      if (oldest === undefined) break;
      this.turns.delete(oldest);
    }
  }

  getWav(turnId: string): Uint8Array | undefined {
    const entry = this.turns.get(turnId);
    return entry ? encodeWav(entry.samples, this.sampleRateHz) : undefined;
  }

  list(): readonly RecordedTurnAudio[] {
    return [...this.turns.entries()].map(([turnId, entry]) => ({
      turnId,
      sampleRateHz: this.sampleRateHz,
      durationMs: Math.round((entry.samples.length / this.sampleRateHz) * 1000),
      byteLength: entry.samples.length * 2,
      truncated: entry.truncated,
    }));
  }

  retainedBytes(): number {
    let total = 0;
    for (const entry of this.turns.values()) total += entry.samples.length * 2;
    return total;
  }

  reset(): void {
    this.preRoll = [];
    this.preRollLength = 0;
    this.open = undefined;
    this.pending = undefined;
    this.attributeOnSeal = undefined;
    this.turns.clear();
  }
}
