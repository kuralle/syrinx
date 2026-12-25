import { describe, expect, it } from "vitest";

import { PipelineBusImpl } from "./pipeline-bus.js";
import type { Reasoner, ReasonerTurn, ReasoningPart } from "./reasoner.js";
import { HedgedReasoner } from "./reasoner-hedge.js";
import type { ScheduledCallback, Scheduler } from "./scheduler.js";
import { ControllableReasoner, ScriptedReasoner, ThrowingReasoner, collectMetrics, collectParts, reply } from "./test-helpers.js";

class FakeScheduler implements Scheduler {
  readonly callbacks = new Map<string, ScheduledCallback>();

  schedule(key: string, _delayMs: number, cb: ScheduledCallback): void {
    this.callbacks.set(key, cb);
  }

  cancel(key: string): void {
    this.callbacks.delete(key);
  }
}

class AbortIgnoringReasoner implements Reasoner {
  signal: AbortSignal | undefined;

  stream(turn: ReasonerTurn): AsyncIterable<ReasoningPart> {
    this.signal = turn.signal;
    return (async function* () {
      await new Promise<void>(() => {});
    })();
  }
}

function setup<P extends Reasoner, B extends Reasoner>(primary: P, backup: B) {
  const scheduler = new FakeScheduler();
  const bus = new PipelineBusImpl();
  void bus.start();
  const hedge = (withBus = false) =>
    collectParts(
      new HedgedReasoner({ primary, backup, hedgeAfterMs: 50, scheduler, ...(withBus ? { bus, contextId: "ctx-1" } : {}) }),
    );
  const fireHedge = async (): Promise<void> => {
    await Promise.resolve();
    void scheduler.callbacks.get("hedge")?.();
    await Promise.resolve();
  };
  return { primary, backup, scheduler, metrics: collectMetrics(bus), hedge, fireHedge };
}

describe("HedgedReasoner", () => {
  it("(a) primary fast — backup never started", async () => {
    const { primary, backup, scheduler, hedge } = setup(new ControllableReasoner(), new ControllableReasoner());

    const stream = hedge();
    primary.emit(...reply("hello"));

    expect(await stream).toEqual(reply("hello"));
    expect(backup.calls).toBe(0);
    expect(scheduler.callbacks.has("hedge")).toBe(false);
  });

  it("(b) hedge fires, primary still wins", async () => {
    const { primary, backup, metrics, hedge, fireHedge } = setup(new ControllableReasoner(), new ControllableReasoner());

    const stream = hedge(true);
    await fireHedge();
    expect(backup.calls).toBe(1);
    expect(metrics).toEqual([["hedge.fired", "1"]]);

    const [text, finish] = reply("primary");
    primary.emit(text!);
    backup.emit({ type: "text-delta", text: "backup" });
    primary.emit(finish!);

    expect(await stream).toEqual(reply("primary"));
    expect(metrics).toEqual([["hedge.fired", "1"], ["hedge.committed_to", "primary"]]);
    expect(backup.signal?.aborted).toBe(true);
  });

  it("(c) backup wins — no interleaving, only the loser is aborted, metrics name the winner", async () => {
    const { primary, backup, metrics, hedge, fireHedge } = setup(
      new AbortIgnoringReasoner(),
      new ScriptedReasoner(reply("backup")),
    );

    const stream = hedge(true);
    await fireHedge();

    expect(await stream).toEqual(reply("backup"));
    expect(backup.calls).toBe(1);
    expect(primary.signal?.aborted).toBe(true);
    expect(backup.turn?.signal.aborted).toBe(false);
    expect(metrics).toEqual([["hedge.fired", "1"], ["hedge.committed_to", "backup"]]);
  });

  it.each<[string, Reasoner]>([
    ["reports an error", new ScriptedReasoner([{ type: "error", cause: new Error("primary down"), recoverable: true }])],
    ["throws", new ThrowingReasoner()],
  ])("(e) fails over to the backup when the primary %s before commit", async (_how, primary) => {
    const { backup, hedge } = setup(primary, new ScriptedReasoner(reply("recovered")));

    expect(await hedge()).toEqual(reply("recovered"));
    expect(backup.calls).toBe(1);
  });

  it("does not hang when the primary throws while the hedge has already fired", async () => {
    const eager: Scheduler = { schedule: (_key, _delayMs, cb) => cb(), cancel: () => {} };
    const hedge = new HedgedReasoner({
      primary: new ThrowingReasoner(),
      backup: new ScriptedReasoner(reply("backup ok")),
      hedgeAfterMs: 0,
      scheduler: eager,
    });

    expect(await collectParts(hedge)).toEqual(reply("backup ok"));
  });

  it("(f) post-commit error forwarded verbatim", async () => {
    const { primary, backup, hedge } = setup(new ControllableReasoner(), new ControllableReasoner());
    const parts: ReasoningPart[] = [
      { type: "text-delta", text: "partial" },
      { type: "error", cause: new Error("mid-stream"), recoverable: false },
    ];

    const stream = hedge();
    primary.emit(...parts);
    backup.emit({ type: "text-delta", text: "backup-late" });

    expect(await stream).toEqual(parts);
    expect(backup.calls).toBe(0);
  });

  it("(h) forwards client-message from the winning branch, drops it from the discarded branch", async () => {
    const winning: ReasoningPart[] = [{ type: "client-message", payload: { from: "backup" } }, ...reply("backup")];
    const { primary, hedge, fireHedge } = setup(new ControllableReasoner(), new ScriptedReasoner(winning));

    const stream = hedge();
    await fireHedge();
    const parts = await stream;
    expect(parts).toEqual(winning);
    expect(primary.signal?.aborted).toBe(true);

    primary.emit({ type: "client-message", payload: { from: "primary" } });
    await Promise.resolve();
    expect(parts).toEqual(winning);
  });
});
