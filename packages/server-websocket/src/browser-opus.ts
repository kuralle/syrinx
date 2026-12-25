import type { AudioMode } from "@kuralle-syrinx/core";
import {
  pcm16BytesToSamples,
  pcm16SamplesToBytes,
  resamplePcm16Streaming,
  type StreamingPcm16Resampler,
} from "@kuralle-syrinx/core/audio";
import { createBrowserOpusCodec, type BrowserOpusCodec } from "@kuralle-syrinx/media-wasm/opus";

export {
  BROWSER_OPUS_FRAME_DURATION_MS,
  BROWSER_OPUS_SAMPLE_RATE_HZ,
  createBrowserOpusCodec,
  type BrowserOpusCodec,
} from "@kuralle-syrinx/media-wasm/opus";

export interface CodecCapabilityMessage {
  readonly type: "codec_capability";
  readonly downlinkEncoding: "pcm_s16le" | "opus";
  readonly audioMode?: AudioMode;
}

export function parseCodecCapability(value: Record<string, unknown>): CodecCapabilityMessage {
  const { downlinkEncoding, audioMode } = value;
  if (downlinkEncoding !== "pcm_s16le" && downlinkEncoding !== "opus") {
    throw new Error("codec_capability.downlinkEncoding must be pcm_s16le or opus");
  }
  if (audioMode !== undefined && audioMode !== "speech" && audioMode !== "music") {
    throw new Error("codec_capability.audioMode must be speech or music");
  }
  return { type: "codec_capability", downlinkEncoding, ...(audioMode ? { audioMode } : {}) };
}

export class BrowserOpusLink {
  private codec: BrowserOpusCodec | null = null;
  private closed = false;
  private negotiatedMode: AudioMode = "speech";

  constructor(
    private readonly allowDownlink: boolean,
    private readonly configuredMode?: AudioMode,
    private downlink = allowDownlink,
  ) {}

  get downlinkActive(): boolean {
    return this.downlink;
  }

  get audioMode(): AudioMode {
    return this.configuredMode ?? this.negotiatedMode;
  }

  negotiate(downlink: boolean, audioMode: AudioMode = "speech"): void {
    this.downlink = this.allowDownlink && downlink;
    if (audioMode === this.negotiatedMode) return;
    const previous = this.audioMode;
    this.negotiatedMode = audioMode;
    if (this.audioMode === previous) return;
    this.codec?.close();
    this.codec = null;
  }

  decode(wire: Uint8Array, sampleRateHz: number): Uint8Array {
    const codec = this.open();
    if (codec.sampleRateHz !== sampleRateHz) {
      throw new Error(`Browser websocket opus sample rate mismatch: ${String(sampleRateHz)} != ${String(codec.sampleRateHz)}`);
    }
    return pcm16SamplesToBytes(codec.decodeOpusFrame(wire));
  }

  encode(
    pcm: Uint8Array,
    sampleRateHz: number,
    resamplers: Map<string, StreamingPcm16Resampler>,
  ): Uint8Array[] {
    const codec = this.open();
    const samples = pcm16BytesToSamples(pcm);
    return codec.encodePcm16Frame(
      sampleRateHz === codec.sampleRateHz
        ? samples
        : resamplePcm16Streaming(resamplers, samples, sampleRateHz, codec.sampleRateHz),
    );
  }

  flush(): Uint8Array[] {
    return this.codec?.encodePcm16Frame(new Int16Array(0), true) ?? [];
  }

  reset(): void {
    this.codec?.reset();
  }

  close(): void {
    this.closed = true;
    this.codec?.close();
    this.codec = null;
  }

  private open(): BrowserOpusCodec {
    if (this.closed) throw new Error("Browser websocket opus link is closed");
    this.codec ??= createBrowserOpusCodec({ mode: this.audioMode });
    return this.codec;
  }
}
