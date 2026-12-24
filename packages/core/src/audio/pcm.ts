// SPDX-License-Identifier: MIT

// Every function here returns memory that the caller owns. On a little-endian host
// the PCM16 byte layout already matches Int16Array, so one native copy replaces the
// per-sample loop.
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([0x0102]).buffer)[0] === 0x02;

export function pcm16BytesToSamples(audio: Uint8Array): Int16Array {
  if (audio.byteLength % 2 !== 0) {
    throw new Error("PCM16 audio payload must contain an even number of bytes");
  }
  if (IS_LITTLE_ENDIAN) {
    const samples = new Int16Array(audio.byteLength >> 1);
    new Uint8Array(samples.buffer).set(audio);
    return samples;
  }
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const samples = new Int16Array(audio.byteLength / 2);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true);
  }
  return samples;
}

export function pcm16SamplesToBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.byteLength);
  if (IS_LITTLE_ENDIAN) {
    bytes.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
    return bytes;
  }
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i]!, true);
  }
  return bytes;
}

export function bigEndianPcm16BytesToSamples(audio: Uint8Array): Int16Array {
  if (audio.byteLength % 2 !== 0) {
    throw new Error("L16 audio payload must contain an even number of bytes");
  }
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const samples = new Int16Array(audio.byteLength / 2);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, false);
  }
  return samples;
}

export function pcm16SamplesToBigEndianBytes(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.byteLength);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i]!, false);
  }
  return bytes;
}
