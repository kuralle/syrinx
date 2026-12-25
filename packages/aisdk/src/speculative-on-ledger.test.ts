import { describe, expect, it } from "vitest";
import { Route, type IncrementalUnitId, type InMemoryIuLedger } from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import { openBridge, pause, reply } from "./__tests__/test-helpers.js";

type BridgeLedgerAccess = {
  iuLedger: InMemoryIuLedger;
  speculativeDraft: { id: IncrementalUnitId } | null;
};

async function openSpeculative() {
  const t = await openBridge(reply("Answer."), { speculative: true });
  const ledger = t.bridge as unknown as BridgeLedgerAccess;
  return {
    ...t,
    iuLedger: ledger.iuLedger,
    draft: async (contextId: string, text: string) => {
      t.interim(contextId, text);
      await pause(30);
      return ledger.speculativeDraft!.id;
    },
    commit: async (contextId: string, text: string) => {
      t.complete(contextId, text);
      await pause(30);
    },
    state: (id: IncrementalUnitId) => ledger.iuLedger.get(id)?.state,
  };
}

describe("ReasoningBridge speculative-on-ledger", () => {
  it("eos.interim adds a hypothesized IU, matching eos.turn_complete commits it, and a double-commit is an anomaly", async () => {
    const t = await openSpeculative();
    const draftId = await t.draft("turn-1", "hello");
    expect(draftId).toEqual({ contextId: "turn-1", iuId: "turn-1", epoch: 1 });
    expect(t.state(draftId)).toBe("hypothesized");

    await t.commit("turn-1", "hello");
    expect(t.state(draftId)).toBe("committed");

    t.iuLedger.commit(draftId);
    await t.seen("llm.error");
    expect(t.packets).toContainEqual({
      route: Route.Background,
      packet: expect.objectContaining({
        kind: "llm.error",
        component: "iu_ledger",
        contextId: "turn-1",
        isRecoverable: true,
      }),
    });
    await t.close();
  });

  it("eos.retracted revokes the hypothesized IU", async () => {
    const t = await openSpeculative();
    const draftId = await t.draft("turn-1", "book a");
    expect(t.state(draftId)).toBe("hypothesized");

    pushPacket(t.bus, "eos.retracted", "turn-1");
    await pause(30);
    expect(t.state(draftId)).toBe("revoked");
    await t.close();
  });

  it("assigns monotonic epoch across distinct contextIds", async () => {
    const t = await openSpeculative();
    const idA = await t.draft("ctx-a", "first");
    await t.commit("ctx-a", "first");
    const idB = await t.draft("ctx-b", "second");

    expect(idA.epoch).toBe(1);
    expect(idB.epoch).toBe(2);
    await t.close();
  });
});
