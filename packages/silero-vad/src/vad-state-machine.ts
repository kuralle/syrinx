import {
  Route,
  type PipelineBus,
  type PluginConfig,
  type VadSpeechActivityPacket,
  type VadSpeechEndedPacket,
  type VadSpeechStartedPacket,
} from "@kuralle-syrinx/core";

export const WINDOW_SAMPLES_16K = 512;
export const CONTEXT_SAMPLES_16K = 64;

const QUIET_MODEL_RESET_INTERVAL_MS = 5000;

type VadState = "quiet" | "starting" | "speaking" | "stopping";

export interface VadTuning {
  readonly confidenceThreshold: number;
  readonly minSilenceDurationMs: number;
  readonly speechPadMs: number;
  readonly speechStartDurationMs: number;
  readonly speakingStateResetIntervalMs: number;
  readonly volumeSmoothingAlpha: number;
  readonly minVolume: number;
}

export function readVadTuning(config: PluginConfig): VadTuning {
  return {
    confidenceThreshold: readNumber(config, "threshold", 0.5),
    minSilenceDurationMs: readNumber(config, "min_silence_duration_ms", 200),
    speechPadMs: readNumber(config, "speech_pad_ms", 80),
    speechStartDurationMs: readNumber(config, "speech_start_duration_ms", 32),
    speakingStateResetIntervalMs: readNumber(config, "speaking_state_reset_interval_ms", 12_000),
    volumeSmoothingAlpha: readSmoothingAlpha(config),
    minVolume: readNumber(config, "min_volume", 0),
  };
}

function readSmoothingAlpha(config: PluginConfig): number {
  const alpha = readNumber(config, "volume_smoothing_alpha", 0.3);
  if (alpha <= 0 || alpha > 1) {
    throw new Error(`volume_smoothing_alpha must be in (0, 1], got ${String(alpha)}`);
  }
  return alpha;
}

export function windowRms(window: Float32Array): number {
  let sumOfSquares = 0;
  for (let i = 0; i < window.length; i += 1) {
    sumOfSquares += window[i]! * window[i]!;
  }
  return Math.sqrt(sumOfSquares / window.length);
}

export class Pcm16WindowBuffer {
  private ring = new Float32Array(WINDOW_SAMPLES_16K * 4);
  private readonly window = new Float32Array(WINDOW_SAMPLES_16K);
  private head = 0;
  private count = 0;

  push(audio: Uint8Array): void {
    const incoming = audio.byteLength >> 1;
    this.reserve(this.count + incoming);
    const mask = this.ring.length - 1;
    const tail = this.head + this.count;
    for (let i = 0; i < incoming; i += 1) {
      const unsigned = audio[i * 2]! | (audio[i * 2 + 1]! << 8);
      this.ring[(tail + i) & mask] = ((unsigned << 16) >> 16) / 32768;
    }
    this.count += incoming;
  }

  next(): Float32Array | null {
    if (this.count < WINDOW_SAMPLES_16K) return null;
    const mask = this.ring.length - 1;
    for (let i = 0; i < WINDOW_SAMPLES_16K; i += 1) {
      this.window[i] = this.ring[(this.head + i) & mask]!;
    }
    this.head = (this.head + WINDOW_SAMPLES_16K) & mask;
    this.count -= WINDOW_SAMPLES_16K;
    return this.window;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  private reserve(required: number): void {
    if (required <= this.ring.length) return;
    let size = this.ring.length;
    while (size < required) size *= 2;
    const grown = new Float32Array(size);
    const mask = this.ring.length - 1;
    for (let i = 0; i < this.count; i += 1) {
      grown[i] = this.ring[(this.head + i) & mask]!;
    }
    this.ring = grown;
    this.head = 0;
  }
}

export class SileroVadStateMachine {
  private vadState: VadState = "quiet";
  private speechFrames = 0;
  private silenceFrames = 0;
  private stoppingSpikeFrames = 0;
  private lastResetMs = Date.now();
  private smoothedVolume = 0;

  constructor(
    private readonly bus: PipelineBus,
    private readonly tuning: VadTuning,
    private readonly onModelReset: () => void,
  ) {}

  noteModelReset(): void {
    this.lastResetMs = Date.now();
  }

  observe(confidence: number, contextId: string, rms?: number): void {
    const now = Date.now();
    if (rms !== undefined) {
      this.smoothedVolume += this.tuning.volumeSmoothingAlpha * (rms - this.smoothedVolume);
    }

    if (this.vadState === "quiet" && now - this.lastResetMs >= QUIET_MODEL_RESET_INTERVAL_MS) {
      this.onModelReset();
      this.lastResetMs = now;
    }

    const isSpeech = confidence >= this.tuning.confidenceThreshold;
    const isLoudEnough = rms === undefined || this.smoothedVolume >= this.tuning.minVolume;
    const isOnset = isSpeech && isLoudEnough;
    const silenceFrameTarget = Math.max(1, Math.ceil(this.tuning.minSilenceDurationMs / 32));

    switch (this.vadState) {
      case "quiet":
        if (isOnset) {
          this.vadState = "starting";
          this.speechFrames = 1;
          this.promoteStartingToSpeakingIfReady(confidence, contextId, now);
        }
        break;

      case "starting":
        if (isOnset) {
          if (!this.promoteStartingToSpeakingIfReady(confidence, contextId, now)) {
            this.speechFrames += 1;
            this.promoteStartingToSpeakingIfReady(confidence, contextId, now);
          }
        } else {
          this.vadState = "quiet";
          this.speechFrames = 0;
        }
        break;

      case "speaking":
        if (isSpeech) {
          if (now - this.lastResetMs >= this.tuning.speakingStateResetIntervalMs) {
            this.onModelReset();
            this.lastResetMs = now;
            this.bus.push(Route.Main, {
              kind: "metric.conversation",
              contextId,
              timestampMs: now,
              name: "vad.state_reset_in_speech",
              value: "1",
            });
          }
          this.emitSpeechActivity(contextId, now);
        } else {
          this.vadState = "stopping";
          this.silenceFrames = 1;
          this.stoppingSpikeFrames = 0;
        }
        break;

      case "stopping":
        if (isSpeech) {
          this.stoppingSpikeFrames += 1;
          if (this.stoppingSpikeFrames >= 2) {
            this.vadState = "speaking";
            this.silenceFrames = 0;
            this.stoppingSpikeFrames = 0;
            this.emitSpeechActivity(contextId, now);
          }
          break;
        }
        this.stoppingSpikeFrames = 0;
        this.silenceFrames += 1;
        if (this.silenceFrames * 32 < this.tuning.minSilenceDurationMs + this.tuning.speechPadMs) break;
        if (this.silenceFrames < silenceFrameTarget) break;

        {
          const hangoverMs = this.silenceFrames * 32;
          this.vadState = "quiet";
          this.silenceFrames = 0;
          this.speechFrames = 0;
          this.stoppingSpikeFrames = 0;
          const ended: VadSpeechEndedPacket = {
            kind: "vad.speech_ended",
            contextId,
            timestampMs: now,
          };
          this.bus.push(Route.Main, ended);
          this.bus.push(Route.Main, {
            kind: "metric.conversation",
            contextId,
            timestampMs: now,
            name: "vad.stop_hangover_ms",
            value: String(hangoverMs),
          });
        }
        break;
    }
  }

  private promoteStartingToSpeakingIfReady(
    confidence: number,
    contextId: string,
    now: number,
  ): boolean {
    if (this.vadState !== "starting") return false;
    if (this.speechFrames * 32 < this.tuning.speechStartDurationMs) return false;

    const startDelayMs = this.speechFrames * 32;
    this.vadState = "speaking";
    this.speechFrames = 0;
    const started: VadSpeechStartedPacket = {
      kind: "vad.speech_started",
      contextId,
      timestampMs: now,
      confidence,
    };
    this.bus.push(Route.Main, started);
    this.bus.push(Route.Main, {
      kind: "metric.conversation",
      contextId,
      timestampMs: now,
      name: "vad.start_delay_ms",
      value: String(startDelayMs),
    });
    this.emitSpeechActivity(contextId, now);
    return true;
  }

  private emitSpeechActivity(contextId: string, now: number): void {
    const activity: VadSpeechActivityPacket = {
      kind: "vad.speech_activity",
      contextId,
      timestampMs: now,
      isAsync: true,
    };
    this.bus.push(Route.Main, activity);
  }
}

function readNumber(config: PluginConfig, key: string, fallback: number): number {
  const value = config[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
