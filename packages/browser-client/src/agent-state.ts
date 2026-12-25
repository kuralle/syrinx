import type { SyrinxStudioMessage } from "./index.js";

export type AgentState =
  | "idle"
  | "listening"
  | "endpointing"
  | "thinking"
  | "speaking"
  | "interrupted";

export interface AgentStateSnapshot {
  readonly state: AgentState;
  readonly sinceMs: number;
  readonly turnId?: string;
}

type AnyMessage = { readonly type: string; readonly [k: string]: unknown };

export function nextAgentState(
  prev: AgentStateSnapshot,
  message: SyrinxStudioMessage | AnyMessage,
  atMs: number,
): AgentStateSnapshot {
  const type = typeof (message as AnyMessage).type === "string" ? (message as AnyMessage).type : "";
  const turnId = typeof (message as AnyMessage).turnId === "string" ? ((message as AnyMessage).turnId as string) : prev.turnId;
  const to = (state: AgentState): AgentStateSnapshot =>
    state === prev.state ? { ...prev, turnId } : { state, sinceMs: atMs, turnId };

  switch (type) {
    case "speech_started":
      return to("listening");
    case "speech_ended":
      return to("endpointing");
    case "stt_output":
    case "turn_complete":
      return to("thinking");
    case "agent_tool_call":
    case "tool_call_started":
    case "tool_call_delayed":
      return to("thinking");
    case "agent_chunk":
      return prev.state === "speaking" ? to("speaking") : to("thinking");
    case "tts_chunk":
      return to("speaking");
    case "agent_interrupted":
      return to("interrupted");
    case "tts_end":
    case "agent_end":
      return prev.state === "speaking" ? to("idle") : prev;
    default:
      return prev;
  }
}

export const INITIAL_AGENT_STATE: AgentStateSnapshot = { state: "idle", sinceMs: 0 };

export function deriveAgentState(
  messages: readonly { readonly message: SyrinxStudioMessage | AnyMessage; readonly atMs: number }[],
): AgentStateSnapshot {
  return messages.reduce((s, { message, atMs }) => nextAgentState(s, message, atMs), INITIAL_AGENT_STATE);
}

export const STATE_STALL_THRESHOLD_MS: Readonly<Record<AgentState, number>> = {
  idle: Number.POSITIVE_INFINITY,
  listening: 60_000,
  endpointing: 5_000,
  thinking: 30_000,
  speaking: 120_000,
  interrupted: 10_000,
};

export function isStalled(snapshot: AgentStateSnapshot, nowMs: number): boolean {
  return nowMs - snapshot.sinceMs > STATE_STALL_THRESHOLD_MS[snapshot.state];
}
