import type { TurnBoundaryEventPacket } from "./packets.js";

export function monotonicNowMs(): number {
  return performance.timeOrigin + performance.now();
}

export type ObservabilityLayer = "infrastructure" | "conversation";

export type TurnLocalizationVerdict = ObservabilityLayer | "none";

export interface TurnLocalizationSignals {
  readonly infrastructureBreached: boolean;
  readonly conversationFlagged: boolean;
}

export function localizeTurn(signals: TurnLocalizationSignals): TurnLocalizationVerdict {
  if (signals.infrastructureBreached) return "infrastructure";
  if (signals.conversationFlagged) return "conversation";
  return "none";
}

export interface TurnTimelineStep {
  readonly boundary: TurnBoundaryEventPacket["boundary"];
  readonly speechId: string;
  readonly monotonicMs: number;
  readonly sincePrevMs: number;
  readonly cancelled: boolean;
}

export function reconstructTurnTimeline(
  events: readonly TurnBoundaryEventPacket[],
  sessionId: string,
  speechId?: string,
): TurnTimelineStep[] {
  const ordered = events
    .filter((e) => e.sessionId === sessionId && (speechId === undefined || e.speechId === speechId))
    .slice()
    .sort((a, b) => a.monotonicMs - b.monotonicMs);
  let prevMs: number | null = null;
  return ordered.map((e) => {
    const sincePrevMs = prevMs === null ? 0 : Math.max(0, e.monotonicMs - prevMs);
    prevMs = e.monotonicMs;
    return {
      boundary: e.boundary,
      speechId: e.speechId,
      monotonicMs: e.monotonicMs,
      sincePrevMs,
      cancelled: e.cancelled === true,
    };
  });
}

export interface MetricTags {
  readonly [key: string]: string | undefined;
  readonly layer?: ObservabilityLayer;
}

export interface MetricsExporter {
  observeHistogram(name: string, valueMs: number, tags: MetricTags): void;
  observeCounter?(name: string, value: number, tags: MetricTags): void;
}

export const noopMetricsExporter: MetricsExporter = {
  observeHistogram() {},
  observeCounter() {},
};

export class InMemoryMetricsExporter implements MetricsExporter {
  readonly histograms: Array<{ name: string; valueMs: number; tags: MetricTags }> = [];
  readonly counters: Array<{ name: string; value: number; tags: MetricTags }> = [];

  observeHistogram(name: string, valueMs: number, tags: MetricTags): void {
    this.histograms.push({ name, valueMs, tags });
  }

  observeCounter(name: string, value: number, tags: MetricTags): void {
    this.counters.push({ name, value, tags });
  }
}
