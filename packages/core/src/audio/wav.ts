import { concatBytes } from "../config-values.js";

export function wavHeader(dataBytes: number, sampleRateHz: number, channels: number): Uint8Array {
  const blockAlign = channels * 2;
  const out = new Uint8Array(44);
  const view = new DataView(out.buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);
  return out;
}

export function pcm16ToWav(pcm: Uint8Array, sampleRateHz: number, channels: number): Uint8Array {
  return concatBytes(wavHeader(pcm.byteLength, sampleRateHz, channels), pcm);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
}
