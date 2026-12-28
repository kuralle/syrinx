import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { CliError, EXIT_CODES } from "./exit-codes.js";

export const FIXTURE_FORMAT = "syrinx.fixture.v1";

export interface FixtureSidecar {
  readonly format: string;
  readonly turnId?: string;
  readonly expectedTranscript?: string;
  readonly agentText?: string;
  readonly audioFile: string;
  readonly audio: { readonly sampleRateHz: number; readonly channels: number; readonly encoding: string };
  readonly capture?: { readonly inputSampleRateHz?: number };
}

export interface LoadedFixture {
  readonly sidecarPath: string;
  readonly sidecar: FixtureSidecar;
  readonly wavPath: string;
}

export function loadFixture(sidecarPath: string): LoadedFixture {
  let raw: string;
  try {
    raw = readFileSync(sidecarPath, "utf8");
  } catch (err) {
    throw new CliError(EXIT_CODES.USAGE, `fixture not found: ${sidecarPath}`, { cause: String(err) });
  }

  let sidecar: FixtureSidecar;
  try {
    sidecar = JSON.parse(raw) as FixtureSidecar;
  } catch (err) {
    throw new CliError(EXIT_CODES.USAGE, `fixture is not valid JSON: ${sidecarPath}`, { cause: String(err) });
  }

  if (sidecar.format !== FIXTURE_FORMAT) {
    throw new CliError(EXIT_CODES.USAGE, `unsupported fixture format "${sidecar.format}" (expected "${FIXTURE_FORMAT}")`);
  }
  if (sidecar.audio.sampleRateHz !== 16000 || sidecar.audio.channels !== 1) {
    throw new CliError(
      EXIT_CODES.USAGE,
      `this replay path needs mono 16 kHz audio; fixture is ${String(sidecar.audio.channels)}ch @ ${String(sidecar.audio.sampleRateHz)} Hz`,
    );
  }

  const dir = dirname(sidecarPath);
  const sibling = join(dir, "captured.wav");
  let wavPath: string;
  try {
    readFileSync(sibling);
    wavPath = sibling;
  } catch {
    wavPath = join(dir, sidecar.audioFile);
  }

  return { sidecarPath, sidecar, wavPath };
}

export function normalizeTranscript(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

export interface TranscriptAssertion {
  readonly expectedTranscript: string;
  readonly actualTranscript: string;
  readonly match: boolean;
}

export function assertTranscript(expectedTranscript: string, actualTranscript: string): TranscriptAssertion {
  return {
    expectedTranscript,
    actualTranscript,
    match: normalizeTranscript(expectedTranscript) === normalizeTranscript(actualTranscript),
  };
}
