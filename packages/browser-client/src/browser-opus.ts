import { encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { BROWSER_OPUS_FRAME_DURATION_MS } from "@kuralle-syrinx/media-wasm/opus/browser";
import type { BrowserEnvelopeOptions } from "./audio.js";

export {
  BROWSER_OPUS_FRAME_DURATION_MS,
  BROWSER_OPUS_SAMPLE_RATE_HZ,
  createBrowserOpusCodec,
  loadBrowserOpusModule,
  type BrowserOpusCodec,
} from "@kuralle-syrinx/media-wasm/opus/browser";

export const BROWSER_SUPPORTED_INPUT_CODECS = ["pcm_s16le", "opus"] as const;

export type BrowserWireCodec = "pcm_s16le" | "opus";

export function pickBrowserWireCodec(
  supportedInputCodecs: readonly string[] | undefined,
  opusAvailable: boolean,
): BrowserWireCodec {
  if (opusAvailable && supportedInputCodecs?.includes("opus")) return "opus";
  return "pcm_s16le";
}

export function encodeBrowserOpusEnvelope(
  opusPayload: Uint8Array,
  sampleRateHz: number,
  options: BrowserEnvelopeOptions,
): Uint8Array {
  const { sequence, turnEpoch, audioMode } = options;
  return encodeSyrinxAudioEnvelope(
    { sampleRateHz, sequence, turnEpoch, audioMode, encoding: "opus", durationMs: BROWSER_OPUS_FRAME_DURATION_MS },
    opusPayload,
  );
}

export function encodeBrowserPcmEnvelope(
  audio: Uint8Array,
  sampleRateHz: number,
  options: BrowserEnvelopeOptions,
): Uint8Array {
  const { sequence, turnEpoch, audioMode } = options;
  return encodeSyrinxAudioEnvelope({ sampleRateHz, sequence, turnEpoch, audioMode }, audio);
}
