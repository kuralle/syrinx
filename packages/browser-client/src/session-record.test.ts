import { describe, expect, it } from "vitest";
import { applyMessage, buildSessionRecord, DEFAULT_LIMITS, emptySessionRecord, type TurnRecord } from "./session-record.js";

type Message = { readonly type: string; readonly [field: string]: unknown };

const timed = (messages: readonly Message[]) => messages.map((message, atMs) => ({ message, atMs }));
const record = (...messages: Message[]) => buildSessionRecord(timed(messages));

function turnOf(...messages: Message[]): TurnRecord {
  const { turns } = record(...messages.map((message) => ({ turnId: "t1", ...message })));
  expect(turns).toHaveLength(1);
  return turns[0]!;
}

describe("session record — config", () => {
  it("captures negotiated params from ready", () => {
    const audio = {
      inputSampleRateHz: 16000,
      outputSampleRateHz: 24000,
      encoding: "pcm_s16le",
      binaryEnvelope: "syrinx.audio.v2",
    };
    const r = record({ type: "ready", sessionId: "s1", resumeWindowMs: 30_000, audio: { ...audio, channels: 1 } });
    expect(r.config).toMatchObject({ sessionId: "s1", resumeWindowMs: 30_000, ...audio });
    expect(r.turns).toHaveLength(0);
  });

  it("keeps a caller-supplied wsUrl", () => {
    const r = applyMessage(emptySessionRecord({ wsUrl: "ws://x/ws" }), { type: "ready" }, 0);
    expect(r.config.wsUrl).toBe("ws://x/ws");
  });
});

describe("session record — unknown message types", () => {
  it("tolerates cf_agent_* arriving before ready without throwing or creating turns", () => {
    const r = record(
      { type: "cf_agent_identity", id: "abc" },
      { type: "cf_agent_mcp_servers", servers: [] },
      { type: "ready", audio: { inputSampleRateHz: 16000 } },
    );
    expect(r.turns).toHaveLength(0);
    expect(r.sessionEvents).toHaveLength(3);
    expect(r.config.inputSampleRateHz).toBe(16000);
  });

  it("retains an unknown type that carries a turnId without corrupting the turn", () => {
    const turn = turnOf({ type: "agent_chunk", text: "hi" }, { type: "some_future_message", whatever: true });
    expect(turn.agentText).toBe("hi");
    expect(turn.events).toHaveLength(2);
  });
});

describe("session record — turn assembly", () => {
  it("folds a complete turn across every mutating message type", () => {
    const tool = { toolId: "c1", toolName: "lookup" };
    const turn = turnOf(
      { type: "speech_started" },
      { type: "speech_ended" },
      { type: "stt_chunk", transcript: "what is the" },
      { type: "stt_output", transcript: "what is the deadline", confidence: 0.94 },
      { type: "agent_tool_call", id: "c1", name: "lookup", args: { q: 1 } },
      { type: "tool_call_started", ...tool },
      { type: "tool_call_delayed", ...tool, afterMs: 800 },
      { type: "agent_tool_result", id: "c1", result: "March 1" },
      { type: "tool_call_complete", ...tool },
      { type: "agent_chunk", text: "The deadline " },
      { type: "agent_chunk", text: "is March 1." },
      { type: "tts_chunk", byteLength: 4000 },
      { type: "tts_chunk", byteLength: 6000 },
      { type: "agent_end" },
      { type: "tts_end" },
      { type: "turn_complete", transcript: "what is the deadline" },
      { type: "metrics", speechEndMs: 100, llmTtftMs: 900, ttsTtfbMs: 100, ttfaMs: 1450 },
    );
    expect(turn).toMatchObject({
      userTranscript: "what is the deadline",
      userConfidence: 0.94,
      agentText: "The deadline is March 1.",
      ttsAudioBytes: 10_000,
      complete: true,
      timings: { llmTtftMs: 900 },
      toolCalls: [{ name: "lookup", result: "March 1", phase: "complete", afterMs: 800 }],
    });
    expect(turn.userInterim).toBeUndefined();
    expect(turn.timings).not.toHaveProperty("turnId");
  });

  it("records an interruption with its reason", () => {
    const turn = turnOf({ type: "agent_chunk", text: "The dead" }, { type: "agent_interrupted", reason: "user_speech" });
    expect(turn.interrupted).toEqual({ atMs: 1, reason: "user_speech" });
    expect(turn.complete).toBe(false);
  });

  it("keeps a turn that never completes", () => {
    const turn = turnOf({ type: "speech_started" });
    expect(turn.complete).toBe(false);
    expect(turn.timings).toBeUndefined();
  });

  it("collects errors without ending the turn", () => {
    const error = { component: "llm", category: "recoverable", message: "rate limited" };
    const turn = turnOf({ type: "agent_chunk", text: "a" }, { type: "error", ...error }, { type: "agent_chunk", text: "b" });
    expect(turn.errors).toEqual([{ atMs: 1, ...error }]);
    expect(turn.agentText).toBe("ab");
  });

  it("separates turns by turnId and tolerates interleaving", () => {
    const r = record(
      { type: "agent_chunk", turnId: "t1", text: "one" },
      { type: "agent_chunk", turnId: "t2", text: "two" },
      { type: "agent_chunk", turnId: "t1", text: "!" },
    );
    expect(r.turns.map((t) => t.agentText)).toEqual(["one!", "two"]);
  });

  it("creates a turn from whichever message arrives first, out of order", () => {
    expect(turnOf({ type: "turn_complete", transcript: "late" }, { type: "speech_started" }).userTranscript).toBe("late");
  });
});

describe("session record — bounded by construction", () => {
  it("evicts oldest turns past the cap and counts the loss", () => {
    const messages = Array.from({ length: 6 }, (_, i) => ({ type: "agent_chunk", turnId: `t${i}`, text: "x" }));
    const r = buildSessionRecord(timed(messages), {}, { maxTurns: 3, maxEventsPerTurn: 100 });
    expect(r.turns.map((t) => t.turnId)).toEqual(["t3", "t4", "t5"]);
    expect(r.droppedTurns).toBe(3);
  });

  it("caps events per turn and counts the loss", () => {
    const messages = Array.from({ length: 12 }, () => ({ type: "tts_chunk", turnId: "t1", byteLength: 1 }));
    const [turn] = buildSessionRecord(timed(messages), {}, { maxTurns: 10, maxEventsPerTurn: 5 }).turns;
    expect(turn!.events).toHaveLength(5);
    expect(turn).toMatchObject({ droppedEvents: 7, ttsAudioBytes: 12 });
  });

  it("has sane defaults", () => {
    expect(DEFAULT_LIMITS).toEqual({ maxTurns: 50, maxEventsPerTurn: 500 });
  });
});

describe("session record — purity", () => {
  it("does not mutate the input record", () => {
    const before = emptySessionRecord();
    const after = applyMessage(before, { type: "agent_chunk", turnId: "t1", text: "x" }, 0);
    expect(before.turns).toHaveLength(0);
    expect(after.turns).toHaveLength(1);
  });

  it("is deterministic — same input, same output", () => {
    const messages = [{ type: "agent_chunk", turnId: "t1", text: "a" }, { type: "turn_complete", turnId: "t1" }];
    expect(record(...messages)).toEqual(record(...messages));
  });
});

describe("session record — endpointing decision", () => {
  const metrics = { type: "metrics", speechEndMs: 100, ttfaMs: 500 };

  it.each([
    ["smart_turn", "end_of_speech"],
    ["provider_stt", "force_finalized"],
  ])("folds a %s %s decision from metrics onto the turn, not into timings", (endpointingOwner, endpointingReason) => {
    const turn = turnOf({ ...metrics, endpointingOwner, endpointingReason });
    expect(turn).toMatchObject({ endpointingOwner, endpointingReason });
    expect(turn.timings).toEqual({ speechEndMs: 100, ttfaMs: 500 });
  });

  it("omits the decision when metrics does not carry it (absent means absent)", () => {
    const turn = turnOf(metrics);
    expect(turn.endpointingOwner).toBeUndefined();
    expect(turn.endpointingReason).toBeUndefined();
  });
});
