import { assertAudioFormat, type AudioEncoding, type AudioFormat } from "@kuralle-syrinx/core";

const ENCODINGS = new Map<string, AudioEncoding>([
  ["pcm", "pcm_s16le"],
  ["ulaw", "mulaw"],
  ["alaw", "alaw"],
]);

export function elevenLabsAudioFormat(value: string): AudioFormat {
  const [, codec = "", rate = ""] = /^([a-z]+)_(\d+)$/.exec(value) ?? [];
  const encoding = ENCODINGS.get(codec);
  if (!encoding) throw new Error(`ElevenLabs audio format must be pcm_<rate>, ulaw_8000 or alaw_8000, got ${value}`);
  const format: AudioFormat = { encoding, sampleRateHz: Number(rate), channels: 1 };
  assertAudioFormat(format);
  return format;
}
