import { decodeCanonicalBase64, isCanonicalBase64 } from "@kuralle-syrinx/core";

export function decodeStrictBase64(value: string, fieldName: string): Uint8Array {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${fieldName} must be a non-empty base64 string`);
  }
  if (!isCanonicalBase64(value)) throw new Error(`${fieldName} must be valid base64`);
  return decodeCanonicalBase64(value);
}
