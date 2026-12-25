import type { AudioFormat } from "./packets.js";
import type { AudioCapabilities } from "./plugin-contract.js";

export interface MediaRoutePlan {
  readonly inboundFormat: AudioFormat;
  readonly outboundFormat: AudioFormat;
  readonly inboundPassthrough: boolean;
  readonly outboundPassthrough: boolean;
}

export interface MediaRouteInput {
  readonly transportInput: AudioFormat;
  readonly transportOutput: AudioFormat;
  readonly sttCapabilities?: AudioCapabilities;
  readonly ttsCapabilities?: AudioCapabilities;
  readonly hasLocalPcm16InboundConsumer: boolean;
  readonly hasLocalPcm16OutboundConsumer: boolean;
}

const SESSION_PCM16: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 16_000, channels: 1 };

export function sameAudioFormat(a: AudioFormat, b: AudioFormat): boolean {
  return a.encoding === b.encoding && a.sampleRateHz === b.sampleRateHz && a.channels === b.channels;
}

export function resolveMediaRoutePlan(input: MediaRouteInput): MediaRoutePlan {
  const accepted = input.sttCapabilities?.supportedInputFormats ?? [];
  const produced = input.ttsCapabilities?.supportedOutputFormats ?? [];
  const inboundPassthrough =
    !input.hasLocalPcm16InboundConsumer && accepted.some((format) => sameAudioFormat(format, input.transportInput));
  const outboundPassthrough =
    !input.hasLocalPcm16OutboundConsumer && produced.some((format) => sameAudioFormat(format, input.transportOutput));
  return {
    inboundFormat: inboundPassthrough ? input.transportInput : pcm16Among(accepted),
    outboundFormat: outboundPassthrough ? input.transportOutput : pcm16Among(produced),
    inboundPassthrough,
    outboundPassthrough,
  };
}

function pcm16Among(formats: readonly AudioFormat[]): AudioFormat {
  return formats.find((format) => format.encoding === "pcm_s16le") ?? SESSION_PCM16;
}
