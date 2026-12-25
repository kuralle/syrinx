import { describe, expect, it } from "vitest";
import { deriveAgentState, INITIAL_AGENT_STATE, isStalled, nextAgentState, type AgentState } from "./agent-state.js";

type Message = { readonly type: string; readonly [field: string]: unknown };

const derive = (...messages: Message[]) =>
  deriveAgentState(messages.map((message, i) => ({ message: { turnId: "t1", ...message }, atMs: i * 100 })));

const heard = { type: "stt_output", transcript: "q" };
const speaking = { type: "tts_chunk" };
const interrupted = { type: "agent_interrupted", reason: "user_speech" };

describe("agent state — the full turn cycle", () => {
  it("walks idle → listening → endpointing → thinking → speaking → idle", () => {
    const messages = [
      { type: "speech_started" },
      { type: "speech_ended" },
      heard,
      { type: "tts_chunk", byteLength: 100 },
      { type: "tts_end" },
    ];
    expect([0, 1, 2, 3, 4, 5].map((count) => derive(...messages.slice(0, count)).state)).toEqual([
      "idle", "listening", "endpointing", "thinking", "speaking", "idle",
    ]);
  });

  it("tracks the turnId through the cycle", () => {
    expect(derive({ type: "speech_started", turnId: "t7" }, { ...speaking, turnId: "t7" }).turnId).toBe("t7");
  });
});

describe("agent state — transitions", () => {
  it.each<[string, Message[], AgentState]>([
    ["goes to interrupted from speaking", [speaking, interrupted], "interrupted"],
    [
      "holds interrupted through tts_end rather than settling to idle",
      [speaking, interrupted, { type: "tts_end" }],
      "interrupted",
    ],
    ["leaves interrupted when the next turn starts",
      [speaking, interrupted, { type: "speech_started", turnId: "t2" }], "listening"],
    ["shows listening the moment the caller speaks over the agent",
      [speaking, { type: "speech_started", turnId: "t2" }], "listening"],
    ["stays thinking across a tool call",
      [heard, { type: "agent_tool_call", id: "c1", name: "lookup" }, { type: "tool_call_delayed", toolId: "c1", afterMs: 800 }],
      "thinking"],
    ["agent_chunk before audio is thinking, not speaking", [heard, { type: "agent_chunk", text: "The" }], "thinking"],
    ["agent_chunk after audio starts keeps it speaking", [speaking, { type: "agent_chunk", text: "more" }], "speaking"],
    ["ignores unknown message types",
      [{ type: "cf_agent_identity" }, { type: "cf_agent_mcp_servers" }, { type: "some_future_message" }], "idle"],
  ])("%s", (_case, messages, state) => {
    expect(derive(...messages).state).toBe(state);
  });

  it("does not reset sinceMs when a message re-asserts the same state", () => {
    const first = nextAgentState(INITIAL_AGENT_STATE, speaking, 100);
    expect(nextAgentState(first, speaking, 900)).toMatchObject({ state: "speaking", sinceMs: 100 });
  });

  it("is pure — the previous snapshot is unchanged", () => {
    nextAgentState(INITIAL_AGENT_STATE, { type: "speech_started" }, 5);
    expect(INITIAL_AGENT_STATE).toEqual({ state: "idle", sinceMs: 0 });
  });
});

describe("agent state — stall detection", () => {
  it.each<[string, AgentState, number, boolean]>([
    ["accepts a short endpointing state", "endpointing", 4_000, false],
    ["flags an endpointing state held too long", "endpointing", 6_000, true],
    ["never flags idle", "idle", 10_000_000, false],
    ["flags a hung tool call as a stalled thinking state", "thinking", 31_000, true],
  ])("%s", (_case, state, nowMs, stalled) => {
    expect(isStalled({ state, sinceMs: 0 }, nowMs)).toBe(stalled);
  });
});
