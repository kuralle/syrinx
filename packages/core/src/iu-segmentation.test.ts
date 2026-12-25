import { describe, expect, it, vi } from "vitest";
import { VoiceAgentSession } from "./voice-agent-session.js";
import {
  Route,
  TurnSegmentation,
  type InteractionDecision,
  type InteractionObservation,
  type InteractionPolicy,
  type PipelineBus,
  type ReasonerTurn,
  type VoicePlugin,
} from "./index.js";
import type { InterruptionDetectedPacket, TtsWordTimestamp } from "./packets.js";
import {
  HEARD_PREFIX_ESTIMATED_METRIC,
  HEARD_PREFIX_PRECISION_METRIC,
  truncateAtWordBoundary,
} from "./heard-assistant-prefix.js";
import type { TranscriptViews } from "./transcript-views.js";
import { collectPackets, pushPacket } from "./testing.js";
import { collectMetrics, settle } from "./test-helpers.js";

const FULL_REPLY = "Alpha beta gamma delta epsilon zeta eta theta.";

class BackchannelPolicy implements InteractionPolicy {
  observe(obs: InteractionObservation): readonly InteractionDecision[] {
    if (obs.kind === "stt_final" && obs.text.trim() === "mm-hmm") {
      return [{ kind: "backchannel", cue: "mm_hmm" }];
    }
    return [];
  }

  reset(): void {}
}

class HistoryCapturingBridge implements VoicePlugin {
  readonly histories: Array<ReasonerTurn["messages"]> = [];
  private views: TranscriptViews | null = null;

  bindTranscriptViews(views: TranscriptViews): void {
    this.views = views;
  }

  async initialize(bus: PipelineBus): Promise<void> {
    bus.on("eos.turn_complete", () => {
      const committed = this.views?.committedTranscript() ?? [];
      this.histories.push(committed.map(({ role, text }) => ({ role, content: text })));
    });
  }

  async close(): Promise<void> {}
}

function userId(contextId: string) {
  return { contextId, iuId: contextId, epoch: 1 };
}

function assistantId(contextId: string) {
  return { contextId, iuId: `${contextId}#assistant`, epoch: 1 };
}

async function bargeInAt(
  playedOutMs: number,
  { words, bridge }: { words?: readonly TtsWordTimestamp[]; bridge?: VoicePlugin } = {},
) {
  const session = new VoiceAgentSession({ plugins: {}, minInterruptionMs: 0 });
  if (bridge) session.registerPlugin("bridge", bridge);
  const metrics = collectMetrics(session.bus);
  await session.start();

  pushPacket(session.bus, "eos.turn_complete", "turn-barge", { text: "question", transcripts: [] }, 100);
  await settle(20);
  pushPacket(session.bus, "llm.delta", "turn-barge", { text: FULL_REPLY }, 150);
  await settle(20);
  pushPacket(session.bus, "tts.audio", "turn-barge", { audio: new Uint8Array(64000), sampleRateHz: 16000 }, 200);
  if (words) pushPacket(session.bus, "tts.word_timestamps", "turn-barge", { words }, 210);
  pushPacket(session.bus, "tts.playout_progress", "turn-barge", { playedOutMs, complete: false }, 250);
  await settle(50);
  session.bus.push(Route.Main, {
    kind: "interrupt.detected",
    contextId: "turn-barge",
    timestampMs: 260,
    source: "client",
  } satisfies InterruptionDetectedPacket);
  await settle(30);
  const interruptedIu = { ...session.iuLedger.get(assistantId("turn-barge")) };
  pushPacket(session.bus, "llm.done", "turn-barge", { text: FULL_REPLY }, 270);
  await settle(20);

  return {
    session,
    interruptedIu,
    heard: session.committedTranscript("turn-barge").find((message) => message.role === "assistant")?.text ?? "",
    metric: (name: string) => metrics.filter(([metricName]) => metricName === name).map(([, value]) => value),
  };
}

describe("iu-segmentation", () => {
  it("stamps every transcript emission with a ledger id", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    const stamped: Array<[event: string, iuId: unknown]> = [];
    await session.start();
    for (const name of ["user_input_partial", "user_input_final", "agent_text_delta", "agent_finished"] as const) {
      session.on(name, (event: { iuId?: unknown }) => stamped.push([name, event.iuId]));
    }

    pushPacket(session.bus, "stt.interim", "turn-1", { text: "hello" }, 100);
    pushPacket(session.bus, "stt.result", "turn-1", { text: "hello", confidence: 0.95 }, 200);
    pushPacket(session.bus, "eos.turn_complete", "turn-1", { text: "hello", transcripts: [] }, 250);
    pushPacket(session.bus, "llm.delta", "turn-1", { text: "Hi there." }, 300);
    pushPacket(session.bus, "llm.done", "turn-1", { text: "Hi there." }, 400);
    await settle(30);

    expect(stamped).toEqual([
      ["user_input_partial", userId("turn-1")],
      ["user_input_final", userId("turn-1")],
      ["user_input_final", userId("turn-1")],
      ["agent_text_delta", assistantId("turn-1")],
      ["agent_finished", assistantId("turn-1")],
    ]);
    await session.close();
  });

  it("routes ledger anomalies to the observability seam", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    await session.start();
    const errors = collectPackets(session.bus, "llm.error");

    const id = userId("anomaly-ctx");
    session.iuLedger.add({ id, kind: "user_turn", state: "hypothesized" });
    session.iuLedger.commit(id);
    session.iuLedger.commit(id);
    await settle(20);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ kind: "llm.error", component: "iu_ledger", contextId: "anomaly-ctx" });
    expect(errors[0]?.cause.message).toContain("terminal_op");
    await session.close();
  });
});

describe("transcript views", () => {
  it("shows a hypothesized IU only in the speculative view, and a revoked IU in neither", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    await session.start();

    pushPacket(session.bus, "stt.interim", "hyp-turn", { text: "still forming" }, 100);
    await settle(20);
    expect(session.speculativeTranscript("hyp-turn")).toEqual([
      expect.objectContaining({ role: "user", text: "still forming", state: "hypothesized" }),
    ]);
    expect(session.committedTranscript("hyp-turn")).toEqual([]);

    session.iuLedger.revoke(userId("hyp-turn"));
    expect(session.speculativeTranscript("hyp-turn")).toEqual([]);
    expect(session.committedTranscript("hyp-turn")).toEqual([]);
    await session.close();
  });

  it("backchannel creates no ledger entry, no bridge input, and no committed or reasoner history", async () => {
    const bridge = new HistoryCapturingBridge();
    const session = new VoiceAgentSession({ plugins: {}, interactionPolicy: new BackchannelPolicy() });
    session.registerPlugin("bridge", bridge);
    const inputs = collectPackets(session.bus, "user.input");
    const replies = collectPackets(session.bus, "llm.done");
    await session.start();

    pushPacket(session.bus, "stt.interim", "bc-turn", { text: "mm-hmm" }, 100);
    pushPacket(session.bus, "stt.result", "bc-turn", { text: "mm-hmm", confidence: 0.9 }, 200);
    await settle(30);
    expect(session.iuLedger.get(userId("bc-turn"))).toBeUndefined();
    expect(session.iuLedger.get(assistantId("bc-turn"))).toBeUndefined();
    expect(inputs).toEqual([]);
    expect(replies).toEqual([]);

    pushPacket(session.bus, "eos.turn_complete", "next-turn", { text: "real question", transcripts: [] }, 300);
    await settle(50);
    expect(session.committedTranscript()).toEqual([expect.objectContaining({ role: "user", text: "real question" })]);
    expect(bridge.histories.at(-1)).toEqual([{ role: "user", content: "real question" }]);
    await session.close();
  });

  it("barge-in committed view and reasoner messages contain the heard prefix only", async () => {
    const bridge = new HistoryCapturingBridge();
    const words = FULL_REPLY.split(" ").map((word, i) => ({
      word,
      startMs: i === 0 ? 0 : i * 200 + 20,
      endMs: (i + 1) * 200,
    }));
    const { session, interruptedIu, heard, metric } = await bargeInAt(400, { words, bridge });

    expect(interruptedIu.state).toBe("committed");
    expect(interruptedIu.committedPrefix?.ms).toBe(400);
    expect(heard).toBe("Alpha beta");
    expect(metric(HEARD_PREFIX_ESTIMATED_METRIC)).toEqual([]);
    expect(metric(HEARD_PREFIX_PRECISION_METRIC)).toEqual(["exact"]);

    pushPacket(session.bus, "eos.turn_complete", "turn-followup", { text: "follow up", transcripts: [] }, 400);
    await settle(50);
    expect(bridge.histories.at(-1)?.find((message) => message.role === "assistant")?.content).toBe("Alpha beta");
    await session.close();
  });

  it.each([
    ["estimates a shorter heard prefix", 400, truncateAtWordBoundary(FULL_REPLY, 6), ["400"], ["estimated"]],
    ["commits an empty prefix at 0 ms playout", 0, "", [], ["unavailable"]],
    ["clamps to full text when playout exceeds the estimate", 600_000, FULL_REPLY, ["600000"], ["estimated"]],
  ])("barge-in without word timings %s", async (_name, playedOutMs, expected, estimated, precision) => {
    const { session, interruptedIu, heard, metric } = await bargeInAt(playedOutMs);

    expect(interruptedIu.state).toBe("committed");
    expect(interruptedIu.committedPrefix?.ms).toBe(playedOutMs);
    expect(heard).toBe(expected);
    expect(metric(HEARD_PREFIX_ESTIMATED_METRIC)).toEqual(estimated);
    expect(metric(HEARD_PREFIX_PRECISION_METRIC)).toEqual(precision);
    await session.close();
  });
});

describe("TurnSegmentation", () => {
  it("drops a hypothesized turn once it is marked as a backchannel", () => {
    const segmentation = new TurnSegmentation(vi.fn());
    segmentation.onSttPartial("bc-turn");
    expect(segmentation.countEntries()).toBe(1);

    segmentation.markBackchannel("bc-turn");
    expect(segmentation.countEntries()).toBe(0);
  });

  it("records a committed prefix only once the assistant is barged in on", () => {
    const segmentation = new TurnSegmentation(vi.fn());
    segmentation.onAssistantResponseStart("turn-barge");
    expect(segmentation.ledger.get(assistantId("turn-barge"))?.committedPrefix?.ms).toBeUndefined();

    segmentation.onAssistantBargeIn("turn-barge", 400);
    expect(segmentation.ledger.get(assistantId("turn-barge"))?.committedPrefix?.ms).toBe(400);
  });
});
