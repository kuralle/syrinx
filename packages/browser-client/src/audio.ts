import {
  encodeBase64,
  decodeSyrinxAudioEnvelope,
  encodeSyrinxAudioEnvelope,
  hasSyrinxAudioEnvelope,
  type AudioMode,
  type SyrinxAudioEnvelopeHeader,
} from "@kuralle-syrinx/core";
import { pcm16SamplesToBytes } from "@kuralle-syrinx/core/audio";
import type { BrowserOpusCodec } from "./browser-opus.js";
import type { BrowserAudioResampler } from "./resampler.js";

export { BrowserAudioResampler } from "./resampler.js";

export interface BrowserAudioFrameOptions {
  readonly contextId?: string;
  readonly sequence?: number;
}

export interface BrowserEnvelopeOptions {
  readonly audioMode?: AudioMode;
  readonly turnEpoch?: number;
  readonly sequence?: number;
}

export interface BrowserAssistantAudioMetadata extends Required<SyrinxAudioEnvelopeHeader> {
  readonly contextId?: string;
}

export interface EncodeBrowserAudioOptions extends BrowserAudioFrameOptions {
  readonly fromSampleRateHz: number;
  readonly toSampleRateHz: number;
}

export interface SyrinxAudioJsonFrame {
  readonly type: "audio";
  readonly audio: string;
  readonly sampleRateHz: number;
  readonly contextId?: string;
  readonly sequence?: number;
}

export interface BrowserAssistantAudio {
  readonly data: ArrayBuffer;
  readonly metadata?: BrowserAssistantAudioMetadata;
}

export interface AudioJitterBufferOptions {
  readonly targetBufferMs?: number;
  readonly sampleRateHz: number;
}

interface ScheduledAudioFrame {
  readonly buffer: AudioBuffer;
  readonly scheduledTime: number;
  readonly contextId?: string;
  source: AudioBufferSourceNode | null;
}

export function float32ToPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    pcm[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return pcm;
}

export function encodeBrowserAudioFrame(
  input: Float32Array,
  resampler: BrowserAudioResampler,
  options: BrowserAudioFrameOptions = {},
): SyrinxAudioJsonFrame {
  const pcm = resampler.process(input);
  return {
    type: "audio",
    contextId: options.contextId,
    sequence: options.sequence,
    sampleRateHz: resampler.toSampleRateHz,
    audio: encodeBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)),
  };
}

export function encodeBrowserAudioEnvelopeFrame(
  input: Float32Array,
  resampler: BrowserAudioResampler,
  options: BrowserEnvelopeOptions = {},
): Uint8Array {
  const pcm = resampler.process(input);
  return encodeSyrinxAudioEnvelope(
    {
      sampleRateHz: resampler.toSampleRateHz,
      sequence: options.sequence,
      turnEpoch: options.turnEpoch,
      audioMode: options.audioMode,
    },
    new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength),
  );
}

export function pcm16FrameSampleCount(sampleRateHz: number, frameDurationMs = 20): number {
  const sampleRate = readPositiveSampleRate(sampleRateHz, "sampleRateHz");
  if (!Number.isFinite(frameDurationMs) || frameDurationMs <= 0) {
    throw new Error("frameDurationMs must be a positive number");
  }
  return Math.max(1, Math.round(sampleRate * (frameDurationMs / 1000)));
}

export function decodeBrowserAssistantAudio(
  input: ArrayBuffer | ArrayBufferView,
  opusCodec: BrowserOpusCodec | null = null,
  contextIdForEpoch: (turnEpoch: number) => string | undefined = () => undefined,
): BrowserAssistantAudio {
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  if (!hasSyrinxAudioEnvelope(bytes)) {
    return { data: copyArrayBuffer(bytes) };
  }
  const { header, audio } = decodeSyrinxAudioEnvelope(bytes);
  const metadata = { ...header, contextId: contextIdForEpoch(header.turnEpoch) };
  if (header.encoding === "opus") {
    if (!opusCodec) return { data: new ArrayBuffer(0), metadata };
    const pcm = pcm16SamplesToBytes(opusCodec.decodeOpusFrame(audio));
    return { data: copyArrayBuffer(pcm), metadata: { ...metadata, encoding: "pcm_s16le" } };
  }
  if (header.encoding !== "pcm_s16le") {
    throw new Error(`Browser assistant audio must be pcm_s16le or opus, got ${header.encoding}`);
  }
  return { data: copyArrayBuffer(audio), metadata };
}

function readPositiveSampleRate(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive sample rate`);
  return value;
}

function copyArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

const LOWERED_VOLUME = 0.15;
const LOWER_SECONDS = 0.02;
const LOWERED_FOR_SECONDS = 1.2;
const RESTORE_SECONDS = 0.1;

export class AudioJitterBuffer {
  private readonly context: AudioContext;
  private readonly volume: GainNode;
  private readonly scheduledFrames = new Set<ScheduledAudioFrame>();
  private nextScheduledTime = 0;
  private readonly targetBufferMs: number;
  private readonly sampleRateHz: number;
  private readonly contextIds = new Set<string>();
  private lastEnqueuedContextId: string | null = null;
  private readonly playoutWindow = new Map<string, { startTime: number; endTime: number }>();

  get isPlayingOut(): boolean {
    return this.scheduledFrames.size > 0;
  }

  playedOutMs(contextId: string): number {
    const window = this.playoutWindow.get(contextId);
    if (!window) return 0;
    const elapsedMs = (this.context.currentTime - window.startTime) * 1000;
    const scheduledMs = (window.endTime - window.startTime) * 1000;
    return Math.max(0, Math.min(elapsedMs, scheduledMs));
  }

  isPlayoutComplete(contextId: string): boolean {
    const window = this.playoutWindow.get(contextId);
    if (!window) return false;
    return this.context.currentTime >= window.endTime;
  }

  get activeContextId(): string | null {
    return this.scheduledFrames.size > 0 ? this.lastEnqueuedContextId : null;
  }

  constructor(context: AudioContext, options: AudioJitterBufferOptions) {
    this.context = context;
    this.sampleRateHz = options.sampleRateHz;
    this.targetBufferMs = options.targetBufferMs ?? 100;
    this.volume = context.createGain();
    this.volume.connect(context.destination);
  }

  lowerForAMoment(): void {
    const { gain } = this.volume;
    const now = this.context.currentTime;
    gain.cancelScheduledValues(now);
    gain.setTargetAtTime(LOWERED_VOLUME, now, LOWER_SECONDS);
    gain.setTargetAtTime(1, now + LOWERED_FOR_SECONDS, RESTORE_SECONDS);
  }

  enqueue(pcm16Data: ArrayBuffer, contextId?: string): void {
    try {
      const pcm16Array = new Int16Array(pcm16Data);
      
      if (pcm16Array.length === 0) {
        return;
      }
      
      const float32Array = new Float32Array(pcm16Array.length);
      
      for (let i = 0; i < pcm16Array.length; i++) {
        float32Array[i] = pcm16Array[i]! / (pcm16Array[i]! < 0 ? 32768 : 32767);
      }

      const audioBuffer = this.context.createBuffer(1, float32Array.length, this.sampleRateHz);
      audioBuffer.copyToChannel(float32Array, 0);

      const now = this.context.currentTime;
      
      if (this.nextScheduledTime === 0 || this.nextScheduledTime < now) {
        this.nextScheduledTime = now + (this.targetBufferMs / 1000);
      }

      const frame: ScheduledAudioFrame = {
        buffer: audioBuffer,
        scheduledTime: this.nextScheduledTime,
        contextId,
        source: null,
      };

      this.scheduledFrames.add(frame);
      if (contextId) {
        this.contextIds.add(contextId);
        this.lastEnqueuedContextId = contextId;
        const window = this.playoutWindow.get(contextId);
        if (window) {
          window.endTime = this.nextScheduledTime + audioBuffer.duration;
        } else {
          this.playoutWindow.set(contextId, {
            startTime: this.nextScheduledTime,
            endTime: this.nextScheduledTime + audioBuffer.duration,
          });
        }
      }

      const source = this.context.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(this.volume);
      
      frame.source = source;
      source.start(frame.scheduledTime);
      
      source.onended = () => {
        this.scheduledFrames.delete(frame);
        frame.source = null;
      };

      this.nextScheduledTime += audioBuffer.duration;
    } catch (error) {
      console.warn("AudioJitterBuffer: Failed to enqueue audio frame:", error);
    }
  }

  clear(contextId?: string): void {
    const now = this.context.currentTime;
    this.volume.gain.cancelScheduledValues(now);
    this.volume.gain.setValueAtTime(1, now);
    if (contextId) {
      for (const frame of this.scheduledFrames) {
        if (frame.contextId === contextId) {
          if (frame.source) {
            try {
              frame.source.stop();
            } catch {
            }
          }
          this.scheduledFrames.delete(frame);
        }
      }
      this.contextIds.delete(contextId);
      this.playoutWindow.delete(contextId);
      if (this.lastEnqueuedContextId === contextId) this.lastEnqueuedContextId = null;
      this.recomputeNextScheduledTime();
    } else {
      for (const frame of this.scheduledFrames) {
        if (frame.source) {
          try {
            frame.source.stop();
          } catch {
          }
        }
      }
      this.scheduledFrames.clear();
      this.contextIds.clear();
      this.playoutWindow.clear();
      this.lastEnqueuedContextId = null;
      this.nextScheduledTime = 0;
    }
  }

  get bufferedDurationMs(): number {
    if (this.scheduledFrames.size === 0) return 0;
    const now = this.context.currentTime;
    return Math.max(0, (this.nextScheduledTime - now) * 1000);
  }

  get activeContextIds(): readonly string[] {
    return [...this.contextIds];
  }

  private recomputeNextScheduledTime(): void {
    if (this.scheduledFrames.size === 0) {
      this.nextScheduledTime = 0;
      return;
    }
    let maxEnd = 0;
    for (const frame of this.scheduledFrames) {
      const end = frame.scheduledTime + frame.buffer.duration;
      if (end > maxEnd) maxEnd = end;
    }
    this.nextScheduledTime = maxEnd;
  }
}
