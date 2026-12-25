import type { TurnRecord, TurnTimings } from "./session-record.js";
import { FAST_TURN_FLOOR_MS } from "./turn-timeline.js";

export interface StageStats {
  readonly stage: string;
  readonly label: string;
  readonly count: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface SessionMetrics {
  readonly turnCount: number;
  readonly measuredTurnCount: number;
  readonly stages: readonly StageStats[];
  readonly suspiciouslyFastTurnIds: readonly string[];
  readonly floorMs: number;
  readonly unavailable: boolean;
}

const STAGES: readonly { readonly keys: readonly (keyof TurnTimings)[]; readonly stage: string; readonly label: string }[] = [
  { keys: ["eouDelayMs"], stage: "stt", label: "Hearing you" },
  { keys: ["llmTtftMs"], stage: "llm", label: "Thinking (to first word)" },
  { keys: ["ttsTtfbMs"], stage: "tts", label: "Voice (to first audio)" },
  { keys: ["ttfaPlayedMs", "ttfaMs"], stage: "e2e", label: "End to end" },
];

function firstDefined(timings: TurnTimings | undefined, keys: readonly (keyof TurnTimings)[]): number | undefined {
  for (const key of keys) {
    const value = timings?.[key];
    if (typeof value === "number") return value;
  }
  return undefined;
}

export function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, rank - 1));
  return sortedAsc[idx] ?? 0;
}

export function buildSessionMetrics(
  turns: readonly TurnRecord[],
  floorMs: number = FAST_TURN_FLOOR_MS,
): SessionMetrics {
  const measured = turns.filter((t) => t.timings !== undefined);

  const stages = STAGES.map(({ keys, stage, label }) => {
    const values = measured
      .map((t) => firstDefined(t.timings, keys))
      .filter((v): v is number => typeof v === "number")
      .sort((a, b) => a - b);
    return {
      stage,
      label,
      count: values.length,
      medianMs: percentile(values, 50),
      p95Ms: percentile(values, 95),
      maxMs: values.length > 0 ? (values[values.length - 1] ?? 0) : 0,
    };
  }).filter((s) => s.count > 0);

  const suspiciouslyFastTurnIds = measured
    .filter((t) => {
      const e2e = firstDefined(t.timings, ["ttfaPlayedMs", "ttfaMs"]);
      return typeof e2e === "number" && e2e > 0 && e2e < floorMs;
    })
    .map((t) => t.turnId);

  return {
    turnCount: turns.length,
    measuredTurnCount: measured.length,
    stages,
    suspiciouslyFastTurnIds,
    floorMs,
    unavailable: measured.length === 0,
  };
}
