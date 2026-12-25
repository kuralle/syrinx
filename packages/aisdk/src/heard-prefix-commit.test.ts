import { describe, expect, it } from "vitest";
import { Route, type IncrementalUnitId, type InMemoryIuLedger, type ReasonerMessage } from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import { aborted, finish, openBridge, pause, reply, textDelta } from "./__tests__/test-helpers.js";
import type { ReasoningBridge } from "./index.js";

const iuLedger = (bridge: ReasoningBridge) => (bridge as unknown as { iuLedger: InMemoryIuLedger }).iuLedger;
const assistantId = (contextId: string): IncrementalUnitId => ({ contextId, iuId: `${contextId}#assistant`, epoch: 1 });

const FOUR_WORDS = [
  { word: "Hello", startMs: 0, endMs: 200 },
  { word: "world", startMs: 220, endMs: 400 },
  { word: "foo", startMs: 420, endMs: 600 },
  { word: "bar.", startMs: 620, endMs: 800 },
];

interface PlaybackCase {
  readonly name: string;
  readonly generated: string;
  readonly midGeneration?: true;
  readonly sentToTts?: string;
  readonly words?: typeof FOUR_WORDS;
  readonly playedOutMs?: number;
  readonly heard: string;
}

const CASES: PlaybackCase[] = [
  {
    name: "word timestamps + playout position cut at the word boundary",
    generated: "Hello world foo bar.",
    words: FOUR_WORDS,
    playedOutMs: 450,
    heard: "Hello world",
  },
  {
    name: "text sent to TTS when no word timestamps are available",
    generated: "Sentence one. Sentence two.",
    sentToTts: "Sentence one.",
    heard: "Sentence one.",
  },
  {
    name: "text sent to TTS when playout position is unavailable (headless/browser path)",
    generated: "Hello world foo.",
    sentToTts: "Hello world foo.",
    words: FOUR_WORDS.slice(0, 3),
    heard: "Hello world foo.",
  },
  {
    name: "text sent to TTS when interrupted mid-generation, without losing streamed packets",
    generated: "Hello",
    midGeneration: true,
    sentToTts: "Hello",
    heard: "Hello",
  },
];

describe("ReasoningBridge heard-prefix commit (S2-01)", () => {
  it.each(CASES)("barge-in commits the IU and history to the heard prefix: $name", async (playback) => {
    const { generated, midGeneration, sentToTts, words, playedOutMs, heard } = playback;
    const requests: Array<readonly unknown[]> = [];
    const t = await openBridge(async function* ({ signal, messages }) {
      requests.push(messages);
      const first = requests.length === 1;
      yield textDelta(first ? generated : "ok.");
      if (first && midGeneration) {
        await aborted(signal);
        return;
      }
      yield finish("stop");
    });

    t.complete("turn-1", "first question");
    await t.seen(midGeneration ? "llm.delta" : "llm.done", "turn-1");
    if (sentToTts !== undefined) pushPacket(t.bus, "tts.text", "turn-1", { text: sentToTts });
    if (words) pushPacket(t.bus, "tts.word_timestamps", "turn-1", { words });
    if (playedOutMs !== undefined) {
      pushPacket(t.bus, "tts.playout_progress", "turn-1", { playedOutMs, complete: false });
    }
    await pause(20);
    t.interrupt("turn-1");
    await t.seenMetric("llm.history_truncated_to_spoken");

    const iu = iuLedger(t.bridge).get(assistantId("turn-1"))!;
    expect(iu.state).toBe("committed");
    expect(iu.committedPrefix).toEqual({ chars: heard.length, ms: playedOutMs });
    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.delta", contextId: "turn-1", text: generated }),
    });
    expect(t.of("llm.done")).toHaveLength(midGeneration ? 0 : 1);

    t.complete("turn-2", "second question");
    await t.seen("llm.done", "turn-2");
    await t.close();

    expect(requests[1]).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: heard },
      { role: "user", content: "second question" },
    ] satisfies ReasonerMessage[]);
  });

  it("commits assistant IU fully on clean completion without a truncated prefix", async () => {
    const t = await openBridge(reply("Clean answer."));
    t.complete("turn-clean", "question");
    await t.seen("llm.done", "turn-clean");

    const iu = iuLedger(t.bridge).get(assistantId("turn-clean"))!;
    expect(iu.state).toBe("committed");
    expect(iu.committedPrefix).toBeUndefined();
    await t.close();
  });

  it("keeps distinct assistant and user-turn IUs in the ledger for one contextId", async () => {
    const contextId = "turn-dual";
    const t = await openBridge(reply("Answer."), { speculative: true });
    t.interim(contextId, "hello");
    await pause(30);

    const userIu = iuLedger(t.bridge).get({ contextId, iuId: contextId, epoch: 1 });
    const assistantIu = iuLedger(t.bridge).get(assistantId(contextId));
    expect(userIu?.kind).toBe("user_turn");
    expect(assistantIu?.kind).toBe("assistant_response");
    expect(userIu?.id.iuId).toBe(contextId);
    expect(assistantIu?.id.iuId).toBe(`${contextId}#assistant`);
    expect(userIu?.id.epoch).toBe(assistantIu?.id.epoch);
    await t.close();
  });
});
