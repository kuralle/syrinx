import { describe, expect, it } from "vitest";
import {
  HEARD_PREFIX_CHARS_PER_SECOND,
  computeHeardAssistantPrefix,
  truncateAtWordBoundary,
} from "./heard-assistant-prefix.js";

const FULL = "Alpha beta gamma delta epsilon zeta eta theta.";
const WORDS = [
  { word: "Alpha", startMs: 0, endMs: 200 },
  { word: "beta", startMs: 220, endMs: 400 },
  { word: "gamma", startMs: 420, endMs: 600 },
];
const PAST_THE_END_MS = Math.ceil((FULL.length / HEARD_PREFIX_CHARS_PER_SECOND) * 1000) + 5000;

describe("computeHeardAssistantPrefix", () => {
  it.each([
    ["uses exact word timings when available", 400, WORDS, "Alpha beta", "exact"],
    ["estimates a shorter prefix without word timings", 400, [], "Alpha", "estimated"],
    ["returns empty prefix for 0 ms playout without timings", 0, [], "", "unavailable"],
    ["clamps to full text when playout exceeds the estimated length", PAST_THE_END_MS, [], FULL, "estimated"],
  ])("%s", (_name, playedOutMs, wordTimestamps, heard, precision) => {
    expect(computeHeardAssistantPrefix({ emittedText: FULL, playedOutMs, wordTimestamps })).toMatchObject({
      heard,
      precision,
    });
  });
});

describe("truncateAtWordBoundary", () => {
  it("never leaves a partial trailing word", () => {
    expect(truncateAtWordBoundary("Alpha beta gamma", 8)).toBe("Alpha");
    expect(truncateAtWordBoundary("Alpha beta gamma", 3)).toBe("");
  });
});
