import { describe, expect, it } from "vitest";
import {
  fuseEndpointDecision,
  scoreSemanticCompleteness,
  type SemanticEndpointFusionConfig,
} from "./semantic-completeness.js";
import { SEMANTIC_LABELED_UTTERANCES } from "./semantic-fixtures.js";

const fusionConfig: SemanticEndpointFusionConfig = {
  enabled: true,
  finalizeDelayMs: 250,
  incompleteFallbackMs: 2000,
};

const COMPLETE = "What are your office hours?";
const MID_THOUGHT = "I need to know";
const WEAK = "I was wondering if I can still add biology";

const labeled = (category: string) => {
  const fixtures = SEMANTIC_LABELED_UTTERANCES.filter((item) => item.category === category);
  expect(fixtures.length).toBeGreaterThan(0);
  return fixtures;
};

const fuse = (
  soundComplete: boolean,
  text: string,
  overrides: Partial<SemanticEndpointFusionConfig> = {},
  voicedMs = 0,
) => fuseEndpointDecision(soundComplete, scoreSemanticCompleteness(text), voicedMs, { ...fusionConfig, ...overrides });

describe("scoreSemanticCompleteness", () => {
  it.each([
    ["complete utterances as complete", "complete", { complete: true, label: "complete" }],
    ["mid-thought pauses as incomplete", "mid_thought_pause", { complete: false, label: "incomplete" }],
    ["backchannels as complete turns", "backchannel", { complete: true, label: "backchannel" }],
  ])("labels %s", (_name, category, expected) => {
    for (const fixture of labeled(category)) {
      expect(scoreSemanticCompleteness(fixture.text), fixture.id).toMatchObject(expected);
    }
  });

  it.each(["It's with Doctor Perera on the...", "I was thinking, well…"])("hears a trailing-off sentence as unfinished: %s", (text) => {
    expect(scoreSemanticCompleteness(text)).toMatchObject({ complete: false, label: "incomplete" });
  });

  it("does not treat word count alone as a complete turn", () => {
    expect(scoreSemanticCompleteness(WEAK)).toMatchObject({ complete: false, label: "incomplete" });
  });
});

describe("fuseEndpointDecision", () => {
  const release = { release: true, requestFinalize: true, finalizeDelayMs: 250 };
  const waitForFallback = { release: false, requestFinalize: false, finalizeDelayMs: 2000 };

  it.each([
    {
      name: "releases when the turn model and semantics agree on completion",
      actual: () => fuse(true, COMPLETE),
      expected: release,
    },
    {
      name: "defers when the turn model approves but semantics are incomplete",
      actual: () => fuse(true, MID_THOUGHT),
      expected: {
        release: false,
        requestFinalize: false,
        finalizeDelayMs: 250,
        deferReason: "semantic_incomplete",
      },
    },
    {
      name: "never ends a turn on the words alone",
      actual: () => fuse(false, COMPLETE),
      expected: { ...waitForFallback, requestFinalize: true },
    },
    {
      name: "waits for fallback when semantics are weak and the turn model is uncertain",
      actual: () => fuse(false, WEAK),
      expected: waitForFallback,
    },
    {
      name: "asks for the last words while it waits when only the turn model hears an unfinished sentence",
      actual: () => fuse(false, "My account number is four seven one"),
      expected: { ...waitForFallback, requestFinalize: true },
    },
    {
      name: "waits when both the turn model and semantics are incomplete",
      actual: () => fuse(false, MID_THOUGHT),
      expected: waitForFallback,
    },
    {
      name: "falls back to the turn model only when semantic endpointing is disabled",
      actual: () => fuse(true, MID_THOUGHT, { enabled: false }),
      expected: release,
    },
    {
      name: "holds a complete endpoint below the configured minimum speech duration",
      actual: () => fuse(true, COMPLETE, { minSpeechMs: 100 }, 99),
      expected: waitForFallback,
    },
    {
      name: "releases a complete endpoint at the configured minimum speech duration",
      actual: () => fuse(true, COMPLETE, { minSpeechMs: 100 }, 100),
      expected: release,
    },
    {
      name: "keeps an unset minimum and an explicit zero minimum behavior-identical",
      actual: () => fuse(true, COMPLETE, { minSpeechMs: 0 }),
      expected: release,
    },
  ])("$name", ({ actual, expected }) => {
    expect(actual()).toEqual(expected);
  });
});

describe("labeled fusion outcomes vs sound-only", () => {
  it("defers mid-thought pauses when the turn model would have released", () => {
    for (const { id, text } of labeled("mid_thought_pause")) {
      const fused = fuse(true, text);
      expect(fused.release, id).toBe(false);
      expect(fuse(true, text, { enabled: false }).release, id).toBe(true);
      expect(fused.deferReason).toBe("semantic_incomplete");
    }
  });
});
