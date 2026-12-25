export function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return null;
  return value;
}

export function nonNegativeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

export function numberFromString(value: number | string | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function optionalPositiveIntegerString(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be a positive integer string`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer string`);
  return parsed;
}

export function optionalNonNegativeIntegerString(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be a non-negative integer string`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} must be a non-negative integer string`);
  return parsed;
}

export function requireTtsAudioSampleRate(value: unknown): number {
  const sampleRateHz = positiveInteger(value);
  if (sampleRateHz === null) throw new Error("tts.audio sampleRateHz must be a positive integer");
  return sampleRateHz;
}

export function gapValue(expected: number, actual: number): string {
  return JSON.stringify({ expected, actual, missed: actual - expected });
}

export function splitFrames(encoded: Uint8Array, frameBytes: number): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < encoded.byteLength; offset += frameBytes) {
    frames.push(encoded.subarray(offset, offset + frameBytes));
  }
  return frames;
}

export function samplesPerFrame(sampleRateHz: number, frameDurationMs: number): number {
  return Math.max(1, Math.round((sampleRateHz * frameDurationMs) / 1000));
}

export function carrierContextId(label: string, candidates: ReadonlyArray<string | undefined>): string {
  const id = candidates.map((candidate) => candidate?.trim()).find(Boolean);
  return `${label}-${id ?? crypto.randomUUID()}`;
}
