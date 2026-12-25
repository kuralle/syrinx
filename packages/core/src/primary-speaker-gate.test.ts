import { describe, expect, it } from "vitest";
import {
  PrimarySpeakerGate,
  extractSpeakerFingerprint,
  fingerprintSimilarity,
  type PrimarySpeakerGateConfig,
} from "./primary-speaker-gate.js";
import {
  ASSISTANT_ECHO_TONE_HZ,
  BYSTANDER_SPEAKER_TONE_HZ,
  PRIMARY_SPEAKER_TONE_HZ,
  mixPcm16,
  synthesizeTonePcm16,
} from "./primary-speaker-fixtures.js";

const tone = (frequencyHz: number, amplitude?: number) =>
  synthesizeTonePcm16({ frequencyHz, durationMs: 32, ...(amplitude === undefined ? {} : { amplitude }) });

const PRIMARY = tone(PRIMARY_SPEAKER_TONE_HZ);
const BYSTANDER = tone(BYSTANDER_SPEAKER_TONE_HZ);
const ECHO = tone(ASSISTANT_ECHO_TONE_HZ);

function similarity(a: Uint8Array, b: Uint8Array): number {
  return fingerprintSimilarity(extractSpeakerFingerprint(a)!, extractSpeakerFingerprint(b)!);
}

function enrolledGate(config?: PrimarySpeakerGateConfig): PrimarySpeakerGate {
  const gate = new PrimarySpeakerGate(config);
  gate.enrollUserTurnChunk(PRIMARY);
  gate.lockProfileFromFirstTurn();
  return gate;
}

function commitsAfter(gate: PrimarySpeakerGate, chunk: Uint8Array, frames: number): boolean {
  gate.beginBargeInWindow();
  for (let i = 0; i < frames; i += 1) gate.observeBargeInChunk(chunk);
  return gate.shouldCommitBargeIn();
}

describe("fingerprintSimilarity", () => {
  it("separates distinct synthetic speakers by band shape", () => {
    const primary = synthesizeTonePcm16({ frequencyHz: PRIMARY_SPEAKER_TONE_HZ, durationMs: 40 });
    const bystander = synthesizeTonePcm16({ frequencyHz: BYSTANDER_SPEAKER_TONE_HZ, durationMs: 40 });
    expect(similarity(primary, primary)).toBeGreaterThan(0.95);
    expect(similarity(primary, bystander)).toBeLessThan(0.72);
  });
});

describe("PrimarySpeakerGate", () => {
  it.each([
    ["commits barge-in for primary-only sustained speech", PRIMARY, 6, true],
    ["suppresses bystander sustained speech", BYSTANDER, 8, false],
    [
      "allows mixed audio when primary dominates",
      mixPcm16([PRIMARY, tone(BYSTANDER_SPEAKER_TONE_HZ, 0.08)], [1, 1]),
      6,
      true,
    ],
  ])("%s", (_name, chunk, frames, commits) => {
    expect(commitsAfter(enrolledGate(), chunk, frames)).toBe(commits);
  });

  it("suppresses assistant echo over primary profile", () => {
    const gate = enrolledGate();
    gate.observeAssistantPlayout(ECHO);
    expect(commitsAfter(gate, tone(ASSISTANT_ECHO_TONE_HZ, 0.2), 8)).toBe(false);
  });

  it("falls back to permissive commit when no profile is locked", () => {
    const gate = new PrimarySpeakerGate();
    expect(commitsAfter(gate, BYSTANDER, 1)).toBe(true);
    expect(gate.hasProfile()).toBe(false);
  });

  it("commits barge-in when primary similarity beats echo even above threshold", () => {
    const similarityThreshold = 0.72;
    const assistant = mixPcm16([PRIMARY, ECHO], [1, 0.6]);
    expect(similarity(PRIMARY, assistant)).toBeGreaterThan(similarityThreshold);
    expect(similarity(PRIMARY, assistant)).toBeLessThan(similarity(PRIMARY, PRIMARY));

    const gate = enrolledGate({ similarityThreshold, echoDominanceMargin: 0.12 });
    gate.observeAssistantPlayout(assistant);
    expect(commitsAfter(gate, PRIMARY, 6)).toBe(true);
  });

  it("mixes PCM chunks whose byteOffset is odd", () => {
    const backing = new Uint8Array(PRIMARY.byteLength + 1);
    backing.set(PRIMARY, 1);
    const oddOffsetPrimary = backing.subarray(1);
    expect(oddOffsetPrimary.byteOffset % 2).toBe(1);

    expect(mixPcm16([oddOffsetPrimary], [1])).toEqual(PRIMARY);
  });
});
