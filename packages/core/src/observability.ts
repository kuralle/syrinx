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

export interface SpanHandle {
  end(tags?: MetricTags): void;
}

export interface MetricsExporter {
  observeHistogram(name: string, valueMs: number, tags: MetricTags): void;
  observeCounter?(name: string, value: number, tags: MetricTags): void;
  startSpan(name: string, tags: MetricTags): SpanHandle;
}

export const noopMetricsExporter: MetricsExporter = {
  observeHistogram() {},
  observeCounter() {},
  startSpan() {
    return { end() {} };
  },
};

export class InMemoryMetricsExporter implements MetricsExporter {
  readonly histograms: Array<{ name: string; valueMs: number; tags: MetricTags }> = [];
  readonly counters: Array<{ name: string; value: number; tags: MetricTags }> = [];
  readonly spans: Array<{ name: string; tags: MetricTags; durationMs?: number }> = [];

  observeHistogram(name: string, valueMs: number, tags: MetricTags): void {
    this.histograms.push({ name, valueMs, tags });
  }

  observeCounter(name: string, value: number, tags: MetricTags): void {
    this.counters.push({ name, value, tags });
  }

  startSpan(name: string, tags: MetricTags): SpanHandle {
    const startMs = monotonicNowMs();
    const spanIndex = this.spans.length;
    this.spans.push({ name, tags });
    return {
      end: (endTags?: MetricTags) => {
        this.spans[spanIndex] = {
          name,
          tags: endTags ?? tags,
          durationMs: monotonicNowMs() - startMs,
        };
      },
    };
  }
}
