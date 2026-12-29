import { describe, expect, it } from "vitest";
import type { HistoryCompactionPacket, HistoryCompactor, ReasonerMessage } from "@kuralle-syrinx/core";
import { openBridge, pause, replyParts, scriptedReasoner, sessionStore, waitFor } from "./__tests__/test-helpers.js";
import type { HistoryCompactionOptions } from "./index.js";

const SEED_CONSTRAINT = "SEED_CONSTRAINT: caller is org-42, open P1 outage ticket 8842.";
const SEED: ReasonerMessage = { role: "system", content: SEED_CONSTRAINT };

const concatenatingCompactor: HistoryCompactor = {
  compact: async (history) => [{ role: "system", content: history.map((m) => m.content).filter(Boolean).join(" | ") }],
};

const keepsConstraint = (messages: readonly ReasonerMessage[]) =>
  messages.some((m) => m.role === "system" && m.content.includes(SEED_CONSTRAINT));

async function openCompacting(
  seed: ReasonerMessage[],
  historyCompaction?: HistoryCompactionOptions,
  config: Record<string, unknown> = {},
) {
  const store = sessionStore("s1", seed);
  const { reasoner, turns } = scriptedReasoner(replyParts("ok"));
  const t = await openBridge(reasoner, { sessionStore: store, sessionId: "s1", historyCompaction }, config);
  const phase = (name: HistoryCompactionPacket["phase"]) =>
    (t.of("history_compaction") as unknown as HistoryCompactionPacket[]).filter((packet) => packet.phase === name);
  return {
    ...t,
    turns,
    phase,
    persisted: () => store.load("s1"),
    reached: (name: HistoryCompactionPacket["phase"], timeoutMs?: number) =>
      waitFor(() => phase(name).length > 0, timeoutMs),
    ask: async (contextId: string, text: string) => {
      const next = turns.length + 1;
      t.complete(contextId, text);
      await waitFor(() => turns.length === next);
    },
  };
}

describe("HistoryCompactor — managed transition", () => {
  it("keeps a turn-1 constraint represented in history after driving past the high-water mark", async () => {
    const t = await openCompacting([SEED], {
      compactor: concatenatingCompactor,
      highWaterTokens: 40,
      retainMessages: 4,
    });
    for (let turn = 1; turn <= 6; turn += 1) {
      await t.ask(`turn-${turn}`, `Details for turn number ${turn} of the call.`);
    }
    await t.reached("committed");

    await t.ask("turn-final", "One more thing.");
    expect(t.turns).toHaveLength(7);
    expect(keepsConstraint(t.turns.at(-1)!.messages)).toBe(true);

    expect(t.phase("started").some((packet) => packet.beforeMessages > 0)).toBe(true);
    const committed = t.phase("committed")[0]!;
    expect(committed.afterMessages).toBeDefined();
    expect(committed.afterMessages!).toBeLessThan(committed.beforeMessages);

    expect(t.turns.at(-1)!.messages.length).toBeLessThan(t.persisted().length);
    await t.close();
  });

  it("saves the whole conversation, not the summary", async () => {
    const t = await openCompacting([SEED], { compactor: concatenatingCompactor, highWaterTokens: 5, retainMessages: 1 });
    for (let turn = 1; turn <= 4; turn += 1) await t.ask(`turn-${turn}`, `Turn ${turn} text.`);
    await t.reached("committed");
    await t.close();
    expect(t.persisted()).toEqual([
      SEED,
      ...[1, 2, 3, 4].flatMap((turn) => [
        { role: "user", content: `Turn ${turn} text.` },
        { role: "assistant", content: "ok" },
      ]),
    ]);
  });

  it("summarises before max_history_turns would drop a turn, however short the turns are", async () => {
    const t = await openCompacting([], { compactor: concatenatingCompactor }, { max_history_turns: 2 });
    for (let turn = 1; turn <= 5; turn += 1) {
      await t.ask(`turn-${turn}`, `Fact ${turn}.`);
      await pause(20);
    }
    const told = t.turns.at(-1)!.messages.map((message) => message.content).join(" ");
    for (let turn = 1; turn <= 4; turn += 1) expect(told).toContain(`Fact ${turn}.`);
    expect(t.phase("committed").length).toBeGreaterThan(1);
    await t.close();
  });

  it("loses nothing when the summary fails, and tries again after the next reply", async () => {
    let attempts = 0;
    const compactor: HistoryCompactor = {
      compact: async (history) => {
        attempts += 1;
        if (attempts === 1) throw new Error("summariser is down");
        return concatenatingCompactor.compact(history);
      },
    };
    const t = await openCompacting([], { compactor }, { max_history_turns: 1 });
    for (let turn = 1; turn <= 4; turn += 1) {
      await t.ask(`turn-${turn}`, `Fact ${turn}.`);
      await pause(20);
      const told = t.turns.at(-1)!.messages.map((message) => message.content).join(" ");
      for (let past = 1; past < turn; past += 1) expect(told).toContain(`Fact ${past}.`);
    }
    expect(attempts).toBeGreaterThan(1);
    await t.close();
  });

  it("summarises a long saved conversation when the call opens", async () => {
    const saved = Array.from({ length: 30 }, (_, index): ReasonerMessage => ({ role: "user", content: `Old ${index}.` }));
    const t = await openCompacting(saved, { compactor: concatenatingCompactor });
    await t.reached("committed");
    await t.ask("turn-1", "Hello.");
    const { messages } = t.turns[0]!;
    expect(messages.length).toBeLessThan(12);
    expect(messages.map((message) => message.content).join(" ")).toContain("Old 0.");
    await t.close();
  });

  it("without a compactor, tells the model the instructions and the last max_history_turns, and saves everything", async () => {
    const t = await openCompacting([SEED], undefined, { max_history_turns: 2 });
    for (let turn = 1; turn <= 5; turn += 1) await t.ask(`turn-${turn}`, `Turn ${turn} text.`);

    expect(t.turns.at(-1)!.messages).toEqual([
      SEED,
      { role: "user", content: "Turn 3 text.", turnId: "turn-3" },
      { role: "assistant", content: "ok", turnId: "turn-3" },
      { role: "user", content: "Turn 4 text.", turnId: "turn-4" },
      { role: "assistant", content: "ok", turnId: "turn-4" },
    ]);
    await t.close();
    expect(t.persisted()).toHaveLength(11);
  });

  it("never severs a tool-call from its tool-result across the compaction boundary", async () => {
    const t = await openCompacting(
      [
        SEED,
        { role: "user", content: "what's the fee?" },
        { role: "assistant", content: "", toolCallId: "call-1" },
        { role: "tool", content: "$10", toolCallId: "call-1" },
        { role: "user", content: "thanks" },
        { role: "assistant", content: "You're welcome." },
      ],
      { compactor: concatenatingCompactor, highWaterTokens: 5, retainMessages: 5 },
    );
    await t.ask("turn-1", "one more question");
    await t.reached("committed");

    await t.ask("turn-2", "and another");
    const toolMessages = t.turns.at(-1)!.messages.filter((message) => message.toolCallId !== undefined);
    expect(new Set(toolMessages.map((message) => `${message.toolCallId}:${message.role}`))).toEqual(
      new Set(["call-1:assistant", "call-1:tool"]),
    );
    await t.close();
  });

  it("guards re-entrancy: a trigger while a compaction is in flight is a no-op — exactly one compaction runs", async () => {
    const pending: Array<(value: readonly ReasonerMessage[]) => void> = [];
    const compactor: HistoryCompactor = { compact: () => new Promise((resolve) => pending.push(resolve)) };
    const t = await openCompacting([SEED], { compactor, highWaterTokens: 5, retainMessages: 1 });

    await t.ask("turn-1", "first question here");
    await t.reached("started");
    expect(pending).toHaveLength(1);

    await t.ask("turn-2", "second question here");
    expect(pending).toHaveLength(1);
    expect(t.phase("started")).toHaveLength(1);

    pending[0]!([{ role: "system", content: "summary" }]);
    await t.reached("committed");
    expect(pending).toHaveLength(1);
    expect(t.phase("committed")).toHaveLength(1);
    await t.close();
  });

  it("does not add latency to a turn issued while a compaction is in flight", async () => {
    const compactor: HistoryCompactor = {
      compact: async () => {
        await pause(300);
        return [{ role: "system", content: "summary" }];
      },
    };
    const t = await openCompacting([SEED], { compactor, highWaterTokens: 5, retainMessages: 1 });
    await t.ask("turn-1", "trigger compaction");
    await t.reached("started");

    const startedMs = Date.now();
    t.complete("turn-2", "should not wait on compaction");
    await t.seen("llm.done", "turn-2");
    expect(Date.now() - startedMs).toBeLessThan(150);

    await t.reached("committed", 2000);
    await t.close();
  });
});
