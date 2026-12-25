type NativeEncode = Uint8Array & { toBase64?: () => string };
type NativeDecode = Uint8ArrayConstructor & { fromBase64?: (input: string) => Uint8Array };

interface NodeBuffer extends ArrayLike<number> {
  toString(encoding: "base64"): string;
}

interface NodeBufferConstructor {
  from(input: string, encoding: "base64"): NodeBuffer;
  from(input: ArrayBufferLike, byteOffset: number, length: number): NodeBuffer;
}

const ENCODE_CHUNK_BYTES = 0x8000;
const nodeBuffer = (globalThis as { Buffer?: NodeBufferConstructor }).Buffer;

export function isCanonicalBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

export function encodeBase64(bytes: Uint8Array): string {
  const native = bytes as NativeEncode;
  if (typeof native.toBase64 === "function") return native.toBase64();
  if (nodeBuffer) return nodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += ENCODE_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + ENCODE_CHUNK_BYTES));
  }
  return btoa(binary);
}

export function decodeCanonicalBase64(base64: string): Uint8Array {
  const native = Uint8Array as NativeDecode;
  if (typeof native.fromBase64 === "function") return native.fromBase64(base64);
  if (nodeBuffer) return new Uint8Array(nodeBuffer.from(base64, "base64"));
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function decodeBase64(base64: string): Uint8Array {
  return decodeCanonicalBase64(isCanonicalBase64(base64) ? base64 : btoa(atob(base64)));
}
