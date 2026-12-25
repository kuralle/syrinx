import { describe, expect, it, vi } from "vitest";
import type { IncrementalUnit, IncrementalUnitId } from "./incremental-unit.js";
import { InMemoryIuLedger, type IuLedgerAnomaly } from "./iu-ledger.js";

function makeId(contextId: string, iuId: string, epoch = 1): IncrementalUnitId {
  return { contextId, iuId, epoch };
}

function makeIu(
  contextId = "ctx-a",
  iuId = "iu-1",
  kind: IncrementalUnit["kind"] = "user_turn",
  epoch = 1,
): IncrementalUnit {
  return { id: makeId(contextId, iuId, epoch), kind, state: "hypothesized" };
}

function observedLedger(...ius: IncrementalUnit[]) {
  const onEvent = vi.fn<(a: IuLedgerAnomaly) => void>();
  const ledger = new InMemoryIuLedger(onEvent);
  for (const iu of ius) ledger.add(iu);
  return { ledger, onEvent };
}

function countMapGetsDuring(fn: () => void): number {
  const get = vi.spyOn(Map.prototype, "get");
  try {
    fn();
    return get.mock.calls.length;
  } finally {
    get.mockRestore();
  }
}

describe("InMemoryIuLedger", () => {
  it("returns the registered hypothesized IU, and undefined for an unknown id", () => {
    const iu = makeIu();
    const { ledger } = observedLedger(iu);
    expect(ledger.get(iu.id)).toBe(iu);
    expect(ledger.get(iu.id)?.state).toBe("hypothesized");
    expect(ledger.get(makeId("missing", "iu-1"))).toBeUndefined();
  });

  it("overwrites an existing iuId with the latest add", () => {
    const first = makeIu("ctx-a", "iu-1", "user_turn", 1);
    const { ledger } = observedLedger(first, makeIu("ctx-a", "iu-1", "assistant_response", 2));
    expect(ledger.get(first.id)?.kind).toBe("assistant_response");
    expect(ledger.get(first.id)?.id.epoch).toBe(2);
  });

  it("commits one hypothesized IU and revokes another in the same context", () => {
    const [kept, dropped] = [makeIu("ctx-a", "iu-commit", "assistant_response"), makeIu("ctx-a", "iu-revoke")];
    const { ledger, onEvent } = observedLedger(kept, dropped);
    ledger.commit(kept.id);
    ledger.revoke(dropped.id);
    expect(ledger.get(kept.id)?.state).toBe("committed");
    expect(ledger.get(dropped.id)?.state).toBe("revoked");
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("records committedPrefix when provided", () => {
    const iu = makeIu("ctx-a", "iu-1", "tts_segment");
    const { ledger } = observedLedger(iu);
    ledger.commit(iu.id, { ms: 800, chars: 40 });
    expect(ledger.get(iu.id)?.committedPrefix).toEqual({ ms: 800, chars: 40 });
  });

  it.each([
    ["commit", "commit", "committed"],
    ["commit", "revoke", "committed"],
    ["revoke", "revoke", "revoked"],
  ] as const)("after %s, %s is a no-op that fires terminal_op", (first, op, state) => {
    const iu = makeIu();
    const { ledger, onEvent } = observedLedger(iu);
    ledger[first](iu.id);
    ledger[op](iu.id);
    expect(ledger.get(iu.id)?.state).toBe(state);
    expect(onEvent.mock.calls).toEqual([[{ kind: "terminal_op", op, id: iu.id, state }]]);
  });

  it.each(["commit", "revoke"] as const)("%s fails open on an unknown iuId with an unknown_iu anomaly", (op) => {
    const { ledger, onEvent } = observedLedger();
    const id = makeId("missing", "iu-1");
    expect(() => ledger[op](id)).not.toThrow();
    expect(onEvent).toHaveBeenCalledWith({ kind: "unknown_iu", op, id });
  });

  it("latest returns the most recently added IU of the requested kind, or undefined", () => {
    const { ledger } = observedLedger(
      makeIu("ctx-a", "iu-1"),
      makeIu("ctx-a", "iu-2", "assistant_response"),
      makeIu("ctx-a", "iu-3"),
    );
    expect(ledger.latest("ctx-a", "user_turn")?.id.iuId).toBe("iu-3");
    expect(ledger.latest("ctx-a", "tts_segment")).toBeUndefined();
    expect(ledger.latest("missing", "user_turn")).toBeUndefined();
  });

  it("clear removes only the requested context, and ignores an unknown one", () => {
    const [a, b] = [makeIu("ctx-a"), makeIu("ctx-b")];
    const { ledger } = observedLedger(a, b);
    ledger.clear("ctx-missing");
    expect(ledger.get(a.id)?.state).toBe("hypothesized");
    ledger.clear("ctx-a");
    expect(ledger.get(a.id)).toBeUndefined();
    expect(ledger.get(b.id)?.state).toBe("hypothesized");
  });

  it("evicts the oldest context only when a new context exceeds the cap (FIFO)", () => {
    const ledger = new InMemoryIuLedger(() => {}, 3);
    const kept = [makeIu("b"), makeIu("c")];
    const oldest = [makeIu("a", "iu-1"), makeIu("a", "iu-2", "assistant_response")];
    for (const iu of [oldest[0]!, ...kept, oldest[1]!]) ledger.add(iu);
    for (const iu of [...oldest, ...kept]) expect(ledger.get(iu.id)?.state).toBe("hypothesized");

    const newest = makeIu("d");
    ledger.add(newest);
    for (const iu of oldest) expect(ledger.get(iu.id)).toBeUndefined();
    for (const iu of [...kept, newest]) expect(ledger.get(iu.id)?.state).toBe("hypothesized");
  });

  it("commit/get touch only the target ctx bucket regardless of total ctx count", () => {
    const [small, large] = [10, 1000].map((contexts) => {
      const ledger = new InMemoryIuLedger();
      for (let i = 0; i < contexts; i++) ledger.add(makeIu(`ctx-${i}`, `iu-${i}`));
      const target = makeIu("ctx-target", "iu-target");
      ledger.add(target);
      const commitGets = countMapGetsDuring(() => ledger.commit(target.id));
      expect(ledger.get(target.id)?.state).toBe("committed");
      return { commitGets, getGets: countMapGetsDuring(() => ledger.get(target.id)) };
    });
    expect(small!.commitGets).toBeGreaterThan(0);
    expect(large).toEqual(small);
  });
});
