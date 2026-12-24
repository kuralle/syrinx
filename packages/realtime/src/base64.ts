// SPDX-License-Identifier: MIT
//
// This package must run on Workers, so it does not use Node's Buffer (see
// edge-safety.test.ts). The native Uint8Array methods exist on Workers and in
// current browsers; older runtimes use btoa and atob.

type Uint8ArrayWithBase64 = Uint8Array & { toBase64?: () => string };
type Uint8ArrayCtorWithBase64 = typeof Uint8Array & { fromBase64?: (b64: string) => Uint8Array };

const HAS_NATIVE_TO_BASE64 =
  typeof (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64 === "function";
const HAS_NATIVE_FROM_BASE64 =
  typeof (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64 === "function";

export function bytesToBase64(bytes: Uint8Array): string {
  if (HAS_NATIVE_TO_BASE64) {
    return (bytes as Uint8ArrayWithBase64).toBase64!();
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return globalThis.btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  if (HAS_NATIVE_FROM_BASE64) {
    return (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64!(base64);
  }
  const raw = globalThis.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
