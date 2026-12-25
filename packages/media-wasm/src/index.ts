import type { KernelResampler } from "./kernel.js";

export { createMediaKernel, type KernelResampler, type MediaKernel } from "./kernel.js";
export { setMediaKernel } from "./registry.js";

export function twilioInbound(upsampler: KernelResampler, ulaw: Uint8Array): Uint8Array {
  return upsampler.ulawToPcm16Bytes(ulaw);
}

export function twilioOutbound(downsampler: KernelResampler, pcm: Uint8Array): Uint8Array {
  return downsampler.pcm16BytesToUlaw(pcm);
}

export function telnyxInbound(upsampler: KernelResampler, alaw: Uint8Array): Uint8Array {
  return upsampler.alawToPcm16Bytes(alaw);
}

export function telnyxOutbound(downsampler: KernelResampler, pcm: Uint8Array): Uint8Array {
  return downsampler.pcm16BytesToAlaw(pcm);
}
