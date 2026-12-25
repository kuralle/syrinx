import type { MediaKernel } from "./kernel.js";

let installed: MediaKernel | null = null;

export function setMediaKernel(kernel: MediaKernel | null): void {
  installed = kernel;
}

export function installedMediaKernel(): MediaKernel | null {
  return installed;
}

export function lazyMediaKernel(resolve: () => MediaKernel): MediaKernel {
  return {
    memoryByteLength: () => resolve().memoryByteLength(),
    createResampler: (sourceSampleRateHz, targetSampleRateHz) =>
      resolve().createResampler(sourceSampleRateHz, targetSampleRateHz),
    decodeMuLaw: (input) => resolve().decodeMuLaw(input),
    encodeMuLaw: (input) => resolve().encodeMuLaw(input),
    decodeALaw: (input) => resolve().decodeALaw(input),
    encodeALaw: (input) => resolve().encodeALaw(input),
    pcm16Rms: (input) => resolve().pcm16Rms(input),
  };
}
