export { pcm16ToWav } from "@kuralle-syrinx/core/audio";

export function interleaveStereoPcm16(left: Uint8Array, right: Uint8Array): Uint8Array {
  const leftSamples = left.byteLength >> 1;
  const rightSamples = right.byteLength >> 1;
  const frames = Math.max(leftSamples, rightSamples);
  const out = new Uint8Array(frames * 4);
  const lv = new DataView(left.buffer, left.byteOffset, left.byteLength);
  const rv = new DataView(right.buffer, right.byteOffset, right.byteLength);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < frames; i += 1) {
    ov.setInt16(i * 4, i < leftSamples ? lv.getInt16(i * 2, true) : 0, true);
    ov.setInt16(i * 4 + 2, i < rightSamples ? rv.getInt16(i * 2, true) : 0, true);
  }
  return out;
}
