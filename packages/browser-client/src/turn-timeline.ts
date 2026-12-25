import type { TurnRecord, TurnTimings } from "./session-record.js";

export interface TimelineSegment {
  readonly key: string;
  readonly label: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly slowest: boolean;
}

export interface TurnTimeline {
  readonly turnId: string;
  readonly segments: readonly TimelineSegment[];
  readonly totalMs: number;
  readonly unavailable?: "no-metrics" | "insufficient-marks";
  readonly suspiciouslyFast?: { readonly totalMs: number; readonly floorMs: number };
}

export const FAST_TURN_FLOOR_MS = 700;

const MARKS: readonly { readonly field: keyof TurnTimings; readonly label: string }[] = [
  { field: "speechEndMs", label: "You stopped speaking" },
  { field: "textReadyMs", label: "Deciding you're done, transcribing, and thinking" },
  { field: "firstAudioByteMs", label: "Voice (to first audio)" },
  { field: "firstAudioPlayedMs", label: "First audio out" },
  { field: "lastAudioPlayedMs", label: "Agent speaking" },
];

export function buildTurnTimeline(turn: TurnRecord): TurnTimeline {
  const t = turn.timings;
  if (!t) {
    return { turnId: turn.turnId, segments: [], totalMs: 0, unavailable: "no-metrics" };
  }

  const points = MARKS.map(({ field, label }) => ({ label, at: t[field] })).filter(
    (p): p is { label: string; at: number } => typeof p.at === "number",
  );

  if (points.length < 2) {
    return { turnId: turn.turnId, segments: [], totalMs: t.ttfaPlayedMs ?? t.ttfaMs ?? 0, unavailable: "insufficient-marks" };
  }

  const origin = points[0]?.at ?? 0;
  const raw = points.slice(1).map((p, i) => {
    const prev = points[i];
    const startMs = (prev?.at ?? origin) - origin;
    return { key: p.label, label: p.label, startMs, durationMs: Math.max(0, p.at - (prev?.at ?? origin)) };
  });

  const longest = raw.reduce((max, s) => Math.max(max, s.durationMs), 0);
  const segments: TimelineSegment[] = raw.map((s) => ({ ...s, slowest: longest > 0 && s.durationMs === longest }));

  const totalMs = t.ttfaPlayedMs ?? t.ttfaMs ?? (points[points.length - 1]?.at ?? origin) - origin;
  const suspiciouslyFast =
    totalMs > 0 && totalMs < FAST_TURN_FLOOR_MS ? { totalMs, floorMs: FAST_TURN_FLOOR_MS } : undefined;

  return { turnId: turn.turnId, segments, totalMs, ...(suspiciouslyFast ? { suspiciouslyFast } : {}) };
}

export function buildTimelines(turns: readonly TurnRecord[]): readonly TurnTimeline[] {
  return turns.map(buildTurnTimeline);
}

export type EndpointingMarkerKind = "typed" | "endpoint" | "unknown";

export interface EndpointingMarker {
  readonly kind: EndpointingMarkerKind;
  readonly text: string;
}

export function endpointingMarker(owner?: string, reason?: string): EndpointingMarker {
  if (owner === "text") {
    return {
      kind: "typed",
      text: "You typed this turn — nothing transcribed you and nothing judged when you finished, so no endpointer ran.",
    };
  }
  const who =
    owner === "provider_stt"
      ? "The speech-to-text provider"
      : owner === "smart_turn"
        ? "The Smart Turn model"
        : owner === "timer"
          ? "A turn timer"
          : undefined;
  if (who === undefined) {
    return {
      kind: "unknown",
      text: "This backend did not report what ended the turn, so the cause is unknown.",
    };
  }
  const text =
    reason === "force_finalized"
      ? `${who} force-finalized the transcript after a timeout, not a natural end of speech.`
      : `${who} decided you had finished speaking.`;
  return { kind: "endpoint", text };
}
