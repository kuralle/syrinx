import type { VoiceAgentSession, VoiceAgentSessionEvents } from "@kuralle-syrinx/core";
import { onUserTurnEnd } from "./user-turn-end.js";

export type SendMessage = (message: object) => void;

export function forwardSessionEvents(
  session: VoiceAgentSession,
  disposers: Array<() => void>,
  send: SendMessage,
): void {
  const on = <K extends keyof VoiceAgentSessionEvents>(event: K, handler: VoiceAgentSessionEvents[K]): void => {
    session.on(event, handler);
    disposers.push(() => session.off(event, handler));
  };
  const speechEnded = new Set<string>();
  on("user_started_speaking", ({ turnId }) => send({ type: "speech_started", turnId }));
  on("user_stopped_speaking", ({ turnId }) => {
    speechEnded.add(turnId);
    send({ type: "speech_ended", turnId });
  });
  on("user_input_partial", ({ turnId, text }) => send({ type: "stt_chunk", turnId, transcript: text }));
  on("user_input_final", ({ turnId, text, confidence }) => {
    if (!text.trim()) return;
    if (!speechEnded.has(turnId)) {
      speechEnded.add(turnId);
      send({ type: "speech_ended", turnId });
    }
    send({ type: "stt_output", turnId, transcript: text, confidence });
  });
  disposers.push(
    onUserTurnEnd(session.bus, ({ contextId, text }) => {
      send({
        type: "turn_complete",
        turnId: contextId,
        transcript: committedText(session, contextId, "user") ?? text,
      });
    }),
  );
  on("agent_text_delta", ({ turnId, delta }) => send({ type: "agent_chunk", turnId, text: delta }));
  on("agent_client_message", ({ turnId, payload }) => send({ type: "client_message", turnId, payload }));
  on("agent_tool_call", ({ turnId, id, name, args }) => send({ type: "agent_tool_call", turnId, id, name, args }));
  on("agent_tool_result", ({ turnId, id, result }) => send({ type: "agent_tool_result", turnId, id, result }));
  on("tool_call_cue", ({ phase, turnId, toolId, toolName, afterMs }) =>
    send({ type: `tool_call_${phase}`, turnId, toolId, toolName, afterMs }),
  );
  on("agent_finished", ({ turnId }) => send({ type: "agent_end", turnId }));
  on("turn_latency", (event) =>
    send({
      type: "turn_latency",
      turnId: event.turnId,
      ttfaMs: event.ttfaMs,
      anchor: event.anchor,
      unattributedMs: event.unattributedMs,
      parts: event.parts,
      eouDelayMs: event.eouDelayMs,
      llmTtftMs: event.llmTtftMs,
      textAggregationMs: event.textAggregationMs,
      ttsTtfbMs: event.ttsTtfbMs,
      queuedMs: event.queuedMs,
      llmCallCount: event.llmCallCount,
      fillerUsed: event.fillerUsed,
    }),
  );
  on("error", ({ stage, category, message }) => send({ type: "error", component: stage, category, message }));
}

export function sendInterruption(session: VoiceAgentSession, contextId: string, send: SendMessage): void {
  send({ type: "audio_clear", turnId: contextId, reason: "barge_in" });
  send({
    type: "agent_interrupted",
    turnId: contextId,
    reason: "barge_in",
    text: committedText(session, contextId, "assistant"),
  });
}

function committedText(session: VoiceAgentSession, contextId: string, role: "user" | "assistant"): string | undefined {
  const messages = session.committedTranscript(contextId).filter((message) => message.role === role);
  return messages.at(-1)?.text || undefined;
}
