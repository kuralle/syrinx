import { afterEach, describe, expect, it } from "vitest";
import { VoiceAgentSession, type ReasonerMessage } from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import { pause, replyParts, scriptedReasoner, sessionStore } from "./__tests__/test-helpers.js";
import { ReasoningBridge } from "./index.js";

let session: VoiceAgentSession | undefined;
afterEach(async () => {
  await session?.close();
});

async function openCall(config: Record<string, unknown>, stored: ReasonerMessage[] = []) {
  const { reasoner, turns } = scriptedReasoner(replyParts("ok"));
  const store = sessionStore("caller", stored);
  session = new VoiceAgentSession({ plugins: { bridge: config } });
  session.registerPlugin("bridge", new ReasoningBridge(reasoner, { sessionStore: store, sessionId: "caller" }));
  await session.start();
  const { bus } = session;
  return {
    saved: () => store.load("caller"),
    lastSeen: () => turns.at(-1)!.messages.map((message) => message.content),
    ask: async (turn: number) => {
      const contextId = `turn-${String(turn)}`;
      const text = `Question ${String(turn)}.`;
      pushPacket(bus, "stt.result", contextId, { text, confidence: 1 });
      pushPacket(bus, "eos.turn_complete", contextId, { text, transcripts: [] });
      await pause(20);
      pushPacket(bus, "turn.change", `turn-${String(turn + 1)}`, { previousContextId: contextId, reason: "next" });
      await pause(5);
    },
  };
}

describe("what the model is told about earlier turns in a call", () => {
  it("includes the caller's words after the client opens the next turn", async () => {
    const call = await openCall({});
    for (const turn of [1, 2, 3]) await call.ask(turn);
    expect(call.lastSeen()).toEqual(["Question 1.", "ok", "Question 2.", "ok"]);
  });

  it("stops at max_history_turns", async () => {
    const call = await openCall({ max_history_turns: 2 });
    for (const turn of [1, 2, 3, 4]) await call.ask(turn);
    expect(call.lastSeen()).toEqual(["Question 2.", "ok", "Question 3.", "ok"]);
  });

  it("keeps the saved conversation that the call continues", async () => {
    const stored: ReasonerMessage[] = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "I am John." },
      { role: "assistant", content: "Hi John." },
    ];
    const call = await openCall({}, stored);
    for (const turn of [1, 2]) await call.ask(turn);
    expect(call.lastSeen()).toEqual(["Be brief.", "I am John.", "Hi John.", "Question 1.", "ok"]);
    expect((await call.saved()).map((message) => message.content)).toEqual([
      "Be brief.",
      "I am John.",
      "Hi John.",
      "Question 1.",
      "ok",
      "Question 2.",
      "ok",
    ]);
  });
});

describe("an \"okay\" while the agent is talking", () => {
  it("gets no second answer", async () => {
    const { reasoner, turns } = scriptedReasoner(replyParts("It ships today."));
    session = new VoiceAgentSession({ plugins: { bridge: {} } });
    session.registerPlugin("bridge", new ReasoningBridge(reasoner));
    await session.start();
    const { bus } = session;
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "Where is my order?", transcripts: [] });
    await pause(20);
    pushPacket(bus, "tts.audio", "turn-1", { audio: new Uint8Array(64000), sampleRateHz: 16000 });
    await pause(5);

    pushPacket(bus, "vad.speech_started", "turn-2", { confidence: 1 }, 1000);
    pushPacket(bus, "vad.speech_activity", "turn-2", {}, 1250);
    pushPacket(bus, "eos.turn_complete", "turn-2", { text: "Okay.", transcripts: [] });
    await pause(20);
    expect(turns).toHaveLength(1);

    pushPacket(bus, "eos.turn_complete", "turn-3", { text: "Which carrier?", transcripts: [] });
    await pause(20);
    expect(turns).toHaveLength(2);
  });
});

describe("what is saved of a call", () => {
  it("is the whole call, also when the model is told only the last turns", async () => {
    const call = await openCall({ max_history_turns: 1 });
    for (const turn of [1, 2, 3]) await call.ask(turn);
    await session!.close();
    expect((await call.saved()).map((message) => message.content)).toEqual([
      "Question 1.",
      "ok",
      "Question 2.",
      "ok",
      "Question 3.",
      "ok",
    ]);
  });
});
