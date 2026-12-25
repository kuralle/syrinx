import { describe, expect, it } from "vitest";
import { buildSessionRecord, type TurnRecord, type TurnTimings } from "./session-record.js";
import { buildSessionMetrics, percentile } from "./session-metrics.js";

function turn(turnId: string, timings?: TurnTimings): TurnRecord {
  const message = { type: timings ? "metrics" : "speech_started", turnId, ...timings };
  return buildSessionRecord([{ message, atMs: 0 }]).turns[0]!;
}

describe("percentile — nearest-rank", () => {
  it("returns a value that actually occurred", () => {
    const xs = [10, 20, 30, 40, 50];
    expect(xs).toContain(percentile(xs, 50));
    expect(xs).toContain(percentile(xs, 95));
  });

  it.each([
    ["the single sample as p50", [42], 50, 42],
    ["the single sample as p95", [42], 95, 42],
    ["0 for an empty set rather than NaN", [], 50, 0],
    ["the top of the distribution as p95", Array.from({ length: 100 }, (_, i) => i + 1), 95, 95],
  ])("returns %s", (_case, samples, p, expected) => {
    expect(percentile(samples, p)).toBe(expected);
  });
});

describe("session metrics — aggregates", () => {
  it("computes per-stage stats only for stages that have data", () => {
    const { stages } = buildSessionMetrics([
      turn("t1", { eouDelayMs: 100, llmTtftMs: 900, ttfaMs: 1500 }),
      turn("t2", { eouDelayMs: 200, llmTtftMs: 1100, ttfaMs: 1900 }),
    ]);
    expect(stages.map((s) => s.stage)).toEqual(["stt", "llm", "e2e"]);
    expect(stages[0]!.medianMs).toBe(100);
    expect(stages[2]!.maxMs).toBe(1900);
  });

  it("counts measured turns separately from total turns", () => {
    const metrics = buildSessionMetrics([turn("t1", { ttfaMs: 1200 }), turn("t2"), turn("t3")]);
    expect(metrics).toMatchObject({ turnCount: 3, measuredTurnCount: 1, unavailable: false });
  });

  it.each([
    ["nothing carried timings", [turn("t1"), turn("t2")]],
    ["the session is empty", []],
  ])("reports unavailable when %s", (_case, turns) => {
    expect(buildSessionMetrics(turns)).toMatchObject({ turnCount: turns.length, unavailable: true, stages: [] });
  });
});

describe("session metrics — the floor, not just the ceiling", () => {
  it("flags turns that replied implausibly fast", () => {
    const m = buildSessionMetrics([
      turn("slow", { ttfaMs: 2000 }),
      turn("premature", { ttfaMs: 420 }),
      turn("normal", { ttfaMs: 1100 }),
    ]);
    expect(m.suspiciouslyFastTurnIds).toEqual(["premature"]);
    expect(m.floorMs).toBe(700);
  });

  it.each<[string, TurnTimings, number | undefined, string[]]>([
    ["does not flag a zero e2e", { ttfaMs: 0 }, undefined, []],
    ["does not flag a missing e2e", { eouDelayMs: 50 }, undefined, []],
    ["prefers ttfaPlayedMs over ttfaMs when both are present", { ttfaMs: 2000, ttfaPlayedMs: 420 }, undefined, ["t1"]],
    ["respects a caller-supplied floor", { ttfaMs: 1500 }, 2000, ["t1"]],
  ])("%s", (_case, timings, floorMs, flagged) => {
    expect(buildSessionMetrics([turn("t1", timings)], floorMs).suspiciouslyFastTurnIds).toEqual(flagged);
  });
});
