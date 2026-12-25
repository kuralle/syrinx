import { decodeCanonicalBase64, encodeBase64, isCanonicalBase64 } from "./base64.js";

export function readPositiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const integer = Math.floor(value);
  return integer > 0 ? integer : fallback;
}

export function readNonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const integer = Math.floor(value);
  return integer >= 0 ? integer : fallback;
}

export function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function applyQueryParams(params: URLSearchParams, extra: Record<string, unknown> | undefined): void {
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      params.set(key, String(value));
      continue;
    }
    for (const item of value) {
      if (item !== undefined && item !== null) params.append(key, String(item));
    }
  }
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

export function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

export function decodeProviderBase64(value: string, name: string): Uint8Array {
  const normalized = value.replace(/\s+/g, "");
  if (normalized.length === 0 || !isCanonicalBase64(normalized)) throw new Error(`${name} must be valid base64`);
  const bytes = decodeCanonicalBase64(normalized);
  if (encodeBase64(bytes) !== normalized) throw new Error(`${name} must be valid base64`);
  return bytes;
}
