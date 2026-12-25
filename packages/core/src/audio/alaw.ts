import { getMediaKernel } from "@kuralle-syrinx/media-wasm";

export function decodeALawToPcm16(input: Uint8Array): Int16Array {
  return getMediaKernel().decodeALaw(input);
}

export function encodePcm16ToALaw(input: Int16Array): Uint8Array {
  return getMediaKernel().encodeALaw(input);
}
