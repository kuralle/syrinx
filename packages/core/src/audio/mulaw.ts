import { getMediaKernel } from "@kuralle-syrinx/media-wasm";

export function decodeMuLawToPcm16(input: Uint8Array): Int16Array {
  return getMediaKernel().decodeMuLaw(input);
}

export function encodePcm16ToMuLaw(input: Int16Array): Uint8Array {
  return getMediaKernel().encodeMuLaw(input);
}
