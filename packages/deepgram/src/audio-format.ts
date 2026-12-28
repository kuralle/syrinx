import { assertAudioFormat, type AudioEncoding, type AudioFormat } from "@kuralle-syrinx/core";

const ENCODINGS = new Map<string, AudioEncoding>([
  ["linear16", "pcm_s16le"],
  ["mulaw", "mulaw"],
  ["alaw", "alaw"],
]);

export function deepgramAudioFormat(encoding: string, sampleRateHz: number): AudioFormat {
  const mapped = ENCODINGS.get(encoding);
  if (!mapped) throw new Error(`Deepgram encoding must be linear16, mulaw or alaw, got ${encoding}`);
  const format: AudioFormat = { encoding: mapped, sampleRateHz, channels: 1 };
  assertAudioFormat(format);
  return format;
}

export function silentFrame({ encoding, sampleRateHz }: AudioFormat): Uint8Array {
  const samples = sampleRateHz / 50;
  if (encoding === "mulaw") return new Uint8Array(samples).fill(0xff);
  if (encoding === "alaw") return new Uint8Array(samples).fill(0xd5);
  return new Uint8Array(samples * 2);
}
