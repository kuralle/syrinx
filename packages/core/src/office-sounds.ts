import { decodeBase64 } from "./base64.js";
import { KEYS_MULAW, ROOM_MULAW } from "./office-sounds-data.js";

export interface OfficeSound {
  readonly pcm: Int16Array;
  readonly sampleRateHz: number;
  readonly gain: number;
}

export interface OfficeBackground {
  readonly ambient: OfficeSound;
  readonly thinking: OfficeSound;
  readonly voiceRoom: number;
  readonly followVoiceLevel: true;
}

const SAMPLE_RATE_HZ = 8000;
const ROOM_GAIN = 0.047;
const KEYS_GAIN = 0.25;
const VOICE_ROOM = 0.1;

function decodeMuLaw(bytes: Uint8Array): Int16Array {
  return Int16Array.from(bytes, (byte) => {
    const code = ~byte & 0xff;
    const magnitude = ((((code & 0x0f) << 3) + 0x84) << ((code >> 4) & 0x07)) - 0x84;
    return code & 0x80 ? -magnitude : magnitude;
  });
}

function sound(mulawBase64: string, gain: number): OfficeSound {
  return { pcm: decodeMuLaw(decodeBase64(mulawBase64)), sampleRateHz: SAMPLE_RATE_HZ, gain };
}

let office: OfficeBackground | undefined;

export function officeBackground(): OfficeBackground {
  office ??= {
    ambient: sound(ROOM_MULAW, ROOM_GAIN),
    thinking: sound(KEYS_MULAW, KEYS_GAIN),
    voiceRoom: VOICE_ROOM,
    followVoiceLevel: true,
  };
  return office;
}
