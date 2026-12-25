import type { UsageRecordedPacket } from "./packets.js";
import type { PipelineBus } from "./pipeline-bus.js";
import type { Reasoner, ReasonerTurn, ReasoningPart } from "./reasoner.js";

export function settle(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function collectMetrics(bus: PipelineBus): Array<[name: string, value: string]> {
  const metrics: Array<[name: string, value: string]> = [];
  bus.on("metric.conversation", ({ name, value }) => {
    metrics.push([name, value]);
  });
  return metrics;
}

export function usage(fields: Omit<UsageRecordedPacket, "kind" | "timestampMs" | "contextId">): UsageRecordedPacket {
  return { kind: "usage.recorded", timestampMs: 1, contextId: "t1", ...fields };
}

export function baseTurn(): ReasonerTurn {
  return { userText: "hi", messages: [{ role: "user", content: "hi" }], signal: new AbortController().signal };
}

export function reply(...deltas: string[]): ReasoningPart[] {
  return [
    ...deltas.map((text): ReasoningPart => ({ type: "text-delta", text })),
    { type: "finish", reason: "stop", text: deltas.join("") },
  ];
}

export async function collectParts(reasoner: Reasoner): Promise<ReasoningPart[]> {
  const parts: ReasoningPart[] = [];
  for await (const part of reasoner.stream(baseTurn())) parts.push(part);
  return parts;
}

export class ScriptedReasoner implements Reasoner {
  calls = 0;
  turn: ReasonerTurn | undefined;

  constructor(private readonly parts: readonly ReasoningPart[]) {}

  stream(turn: ReasonerTurn): AsyncIterable<ReasoningPart> {
    this.calls += 1;
    this.turn = turn;
    return this.play(turn.signal);
  }

  private async *play(signal: AbortSignal): AsyncGenerator<ReasoningPart> {
    for (const part of this.parts) {
      if (signal.aborted) return;
      yield part;
    }
  }
}

export class ThrowingReasoner implements Reasoner {
  async *stream(): AsyncGenerator<ReasoningPart> {
    throw new Error("backend boom");
  }
}

export class ControllableReasoner implements Reasoner {
  calls = 0;
  signal: AbortSignal | undefined;
  private queue: ReasoningPart[] = [];
  private wake: () => void = () => undefined;

  stream(turn: ReasonerTurn): AsyncIterable<ReasoningPart> {
    this.calls += 1;
    this.signal = turn.signal;
    this.queue = [];
    return this.deliver(turn.signal);
  }

  emit(...parts: ReasoningPart[]): void {
    if (this.calls === 0) return;
    this.queue.push(...parts);
    this.wake();
  }

  private async *deliver(signal: AbortSignal): AsyncGenerator<ReasoningPart> {
    while (!signal.aborted) {
      const part = this.queue.shift();
      if (part) {
        yield part;
        if (part.type === "error" || part.type === "suspended" || part.type === "finish") return;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  }
}
