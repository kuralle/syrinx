import { describe, expect, it } from "vitest";
import {
  LatencyFillerController,
  selectLatencyFillerConnective,
  stripRedundantFillerPrefix,
} from "./latency-filler.js";
import { LATENCY_FILLER_FIXTURES } from "./latency-filler-fixtures.js";

describe("selectLatencyFillerConnective", () => {
  it.each(LATENCY_FILLER_FIXTURES)("selects $expectedConnective for $id", ({ id, userText, expectedConnective }) => {
    const turnIndex = id === "statement-1" ? 1 : 0;
    expect(selectLatencyFillerConnective(userText, turnIndex)).toBe(expectedConnective);
  });
});

describe("stripRedundantFillerPrefix", () => {
  it.each([
    ["So,", "So here's the answer.", "here's the answer."],
    ["Well,", "  Well, the deadline passed.", "the deadline passed."],
    ["So,", "So, the plan is simple.", "the plan is simple."],
    ["Well,", "Well, let me explain.", "let me explain."],
  ])("after %j, removes the duplicated connective from %j without leaving a gap", (filler, text, expected) => {
    expect(stripRedundantFillerPrefix(filler, text)).toBe(expected);
  });

  it.each([
    ["So,", "The deadline passed."],
    ["So,", "Some people say..."],
    ["So,", "Social distancing matters"],
    ["Well,", "Wellness is important"],
    ["Well,", "Welcome back"],
    ["Well,", "Wellington is windy"],
  ])("after %j, leaves unrelated text or a longer word alone: %j", (filler, text) => {
    expect(stripRedundantFillerPrefix(filler, text)).toBe(text);
  });
});

describe("LatencyFillerController", () => {
  it("tracks active filler-only state until splice", () => {
    const controller = new LatencyFillerController({ enabled: true });
    expect(controller.start("turn-1", "hello")).toBe("So,");
    expect(controller.isFillerOnly("turn-1")).toBe(true);
    expect(controller.spliceLlmDelta("turn-1", "The answer is ready.")).toBe("The answer is ready.");
    expect(controller.isFillerOnly("turn-1")).toBe(false);
    expect(controller.getState("turn-1")?.spliced).toBe(true);
  });

  it("marks filler cancelled without splicing", () => {
    const controller = new LatencyFillerController({ enabled: true });
    controller.start("turn-1", "hello");
    expect(controller.cancel("turn-1")?.text).toBe("So,");
    expect(controller.isFillerOnly("turn-1")).toBe(false);
    expect(controller.spliceLlmDelta("turn-1", "ignored")).toBe("ignored");
  });
});
