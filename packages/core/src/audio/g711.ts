import type { AudioEncoding } from "../media-plane.js";
import { decodeALawToPcm16 } from "./alaw.js";
import { decodeMuLawToPcm16 } from "./mulaw.js";
import { pcm16SamplesToBytes } from "./pcm.js";

export function isG711(encoding: AudioEncoding): boolean {
  return encoding === "mulaw" || encoding === "alaw";
}

export function g711ToPcm16Bytes(audio: Uint8Array, encoding: AudioEncoding): Uint8Array {
  if (encoding === "mulaw") return pcm16SamplesToBytes(decodeMuLawToPcm16(audio));
  if (encoding === "alaw") return pcm16SamplesToBytes(decodeALawToPcm16(audio));
  return audio;
}
