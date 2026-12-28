import { fromStreamText, ReasoningBridge } from "@kuralle-syrinx/aisdk";
import { Route, VoiceAgentSession, type Reasoner, type ReasonerTurn, type ReasoningPart, type VoicePacket } from "@kuralle-syrinx/core";
import { describe, expect, it } from "vitest";
import { decideWith, failing, pause, scriptedModel, silent } from "./__tests__/fixtures.js";
import { guardReasoner, type Decide, type Guard } from "./index.js";

const LEGAL: Guard = {
  name: "legal_advice",
  instructions: "Does the caller ask for legal advice?",
  message: "I can't give legal advice.",
};
const REPLY: readonly ReasoningPart[] = [
  { type: "stage-timing", stage: "retrieval", durationMs: 1 },
  { type: "text-delta", text: "You should sue." },
  { type: "finish", reason: "stop", text: "You should sue." },
];

function recordedModel(parts: readonly ReasoningPart[] = REPLY) {
  const seen: { turns: ReasonerTurn[]; finished: boolean } = { turns: [], finished: false };
  const reasoner: Reasoner = {
    async *stream(turn) {
      seen.turns.push(turn);
      yield* parts;
      seen.finished = true;
    },
  };
  return { reasoner, seen };
}

async function ask(reasoner: Reasoner, turn: Partial<ReasonerTurn> = {}): Promise<ReasoningPart[]> {
  const parts: ReasoningPart[] = [];
  const signal = new AbortController().signal;
  for await (const part of reasoner.stream({ userText: "Can I sue?", messages: [], signal, ...turn })) parts.push(part);
  return parts;
}

const typesOf = (parts: readonly ReasoningPart[]) => parts.map(({ type }) => type);

describe("guardReasoner", () => {
  it("speaks the guard's message on a call instead of the model's reply, then answers the next turn", async () => {
    const { model } = scriptedModel([{ text: "You should sue them today." }, { text: "We open at nine." }]);
    const decide: Decide = async ({ input }) => ({ legal_advice: JSON.parse(input).callerSaid.includes("sue") ? 0.95 : 0.02 });
    const session = new VoiceAgentSession({ plugins: { bridge: {}, tts: {} } });
    session.registerPlugin("bridge", new ReasoningBridge(guardReasoner(fromStreamText({ model }), { decide, guards: [LEGAL] })));
    session.registerPlugin("tts", { initialize: async () => undefined, close: async () => undefined });
    await session.start();
    const spoken = new Map<string, string>();
    session.bus.on("tts.text", (packet) => {
      const { contextId, text } = packet as VoicePacket & { text: string };
      spoken.set(contextId, `${spoken.get(contextId) ?? ""}${text}`);
    });
    const say = async (contextId: string, text: string) => {
      const isSpoken = new Promise<void>((resolve) => {
        const stop = session.bus.on("tts.done", (packet) => {
          if ((packet as VoicePacket).contextId !== contextId) return;
          stop();
          resolve();
        });
      });
      const turn = { contextId, timestampMs: Date.now(), text };
      session.bus.push(Route.Main, { kind: "stt.result", ...turn, confidence: 1 } as VoicePacket);
      session.bus.push(Route.Main, { kind: "eos.turn_complete", ...turn, transcripts: [] } as VoicePacket);
      await isSpoken;
      await pause(20);
    };

    await say("t1", "Can I sue my landlord?");
    await say("t2", "When do you open?");

    expect(spoken.get("t1")?.trim()).toBe("I can't give legal advice.");
    expect(spoken.get("t2")?.trim()).toBe("We open at nine.");
    await session.close();
  });

  it("lets the model work during the check, and passes its whole reply on after a no", async () => {
    const { reasoner, seen } = recordedModel();
    let hadModelFinished = false;
    const decide: Decide = async () => {
      await pause(20);
      hadModelFinished = seen.finished;
      return { legal_advice: 0.1 };
    };
    expect(await ask(guardReasoner(reasoner, { decide, guards: [LEGAL] }))).toEqual(REPLY);
    expect(hadModelFinished).toBe(true);
  });

  it("stops the model when it blocks, even if the caller of stream never reads on", async () => {
    let wasClosed = false;
    const seen: ReasonerTurn[] = [];
    const reasoner: Reasoner = {
      async *stream(turn) {
        seen.push(turn);
        try {
          yield { type: "text-delta", text: "You" };
          await new Promise((resolve) => turn.signal.addEventListener("abort", resolve));
        } finally {
          wasClosed = true;
        }
      },
    };
    const { decide } = decideWith({ legal_advice: 0.7 }, 10);
    const parts = guardReasoner(reasoner, { decide, guards: [LEGAL] })
      .stream({ userText: "Can I sue?", messages: [], signal: new AbortController().signal })
      [Symbol.asyncIterator]();
    expect((await parts.next()).value).toEqual({
      type: "blocked",
      userFacingMessage: "I can't give legal advice.",
      payload: { guard: "legal_advice", probability: 0.7 },
    });
    await pause(0);
    expect(seen[0]?.signal.aborted).toBe(true);
    expect(wasClosed).toBe(true);
  });

  it("asks every question in one request, with what was said before", async () => {
    const { decide, asked } = decideWith({ legal_advice: 0.69, rude: 0.4 });
    const rude: Guard = { name: "rude", instructions: "Is the caller rude?", message: "Goodbye.", threshold: 0.4 };
    const parts = await ask(guardReasoner(recordedModel().reasoner, { decide, guards: [LEGAL, rude] }), {
      userText: "Yes please.",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "assistant", content: "Shall I explain the law?" },
      ],
    });
    expect(asked.map(({ questions }) => questions)).toEqual([["legal_advice", "rude"]]);
    expect(JSON.parse(asked[0]?.input ?? "")).toEqual({
      conversation: [{ role: "assistant", text: "Shall I explain the law?" }],
      callerSaid: "Yes please.",
    });
    expect(parts).toMatchObject([{ type: "blocked", userFacingMessage: "Goodbye." }]);
  });

  it.each([
    ["fails", failing, "the decision model is down"],
    ["takes too long", silent, "The decision model did not answer within 20 ms"],
    ["skips a question", decideWith({}).decide, 'The decision model did not answer "legal_advice"'],
  ])("answers anyway when the check %s, unless told to block", async (_what, decide, reason) => {
    const options = { decide, guards: [LEGAL], timeoutMs: 20 };
    expect(await ask(guardReasoner(recordedModel().reasoner, options))).toEqual([
      { type: "control", name: "guardrail.check_failed", payload: { reason } },
      ...REPLY,
    ]);
    expect(await ask(guardReasoner(recordedModel().reasoner, { ...options, onFailure: "block" }))).toEqual([
      { type: "blocked", userFacingMessage: "Sorry, I can't answer that right now.", payload: { reason } },
    ]);
  });

  it("drops the model's failure when it blocks, and reports it when it does not", async () => {
    const broken: Reasoner = {
      async *stream() {
        yield { type: "text-delta", text: "You" };
        throw new Error("model failed");
      },
    };
    const guarded = (probability: number) =>
      guardReasoner(broken, { decide: decideWith({ legal_advice: probability }, 10).decide, guards: [LEGAL] });
    expect(typesOf(await ask(guarded(0.9)))).toEqual(["blocked"]);
    await expect(ask(guarded(0.1))).rejects.toThrow("model failed");
  });

  it.each([
    ["during the check", silent],
    ["during the reply", decideWith({ legal_advice: 0 }).decide],
  ])("ends at once when the caller interrupts %s", async (_when, decide) => {
    const hanging: Reasoner = {
      async *stream() {
        await new Promise(() => undefined);
        yield { type: "text-delta", text: "Too late." };
      },
    };
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 10);
    expect(await ask(guardReasoner(hanging, { decide, guards: [LEGAL] }), { signal: caller.signal })).toEqual([]);
  });

  it.each([
    ["resumes a suspended run", { resume: { runId: "r1", data: "approved" } }],
    ["has no words", { userText: " " }],
  ])("does not check a turn that %s", async (_what, turn) => {
    const { decide, asked } = decideWith({ legal_advice: 1 });
    expect(await ask(guardReasoner(recordedModel().reasoner, { decide, guards: [LEGAL] }), turn)).toEqual(REPLY);
    expect(asked).toEqual([]);
  });

  it("warms up the decision model too, and passes prewarm, prepare and settle on to the reasoner", async () => {
    const calls: unknown[] = [];
    const reasoner: Reasoner = {
      ...recordedModel().reasoner,
      prewarm: async ({ sessionId }) => void calls.push(sessionId),
      prepare: async (text) => void calls.push(text),
      settle: async (heard) => void calls.push(heard),
    };
    const { decide, asked } = decideWith({});
    const guarded = guardReasoner(reasoner, { decide, guards: [LEGAL] });
    await guarded.prewarm({ sessionId: "s1" });
    await guarded.prepare("Can I");
    await guarded.settle([{ role: "user", content: "Bye." }]);
    expect(calls).toEqual(["s1", "Can I", [{ role: "user", content: "Bye." }]]);
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["two guards share a name", [LEGAL, LEGAL], 'Two guards have the name "legal_advice"'],
    ["a threshold is a percentage", [{ ...LEGAL, threshold: 70 }], "must be between 0 and 1"],
  ])("refuses to start when %s", (_what, guards, message) => {
    expect(() => guardReasoner(recordedModel().reasoner, { decide: silent, guards })).toThrow(message);
  });
});
