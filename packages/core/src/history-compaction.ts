import type { Reasoner, ReasonerMessage } from "./reasoner.js";

export interface HistoryCompactor {
  compact(history: readonly ReasonerMessage[]): Promise<readonly ReasonerMessage[]>;
}

const DEFAULT_INSTRUCTION =
  "Summarize the conversation so far into a single concise system message a support " +
  "agent can resume the call from. Preserve every stated constraint, fact, decision, " +
  "and open question — these are load-bearing, not color. Drop pleasantries and small talk.";

export class SummarizingHistoryCompactor implements HistoryCompactor {
  constructor(
    private readonly summarizer: Reasoner,
    private readonly opts: { readonly instruction?: string } = {},
  ) {}

  async compact(history: readonly ReasonerMessage[]): Promise<readonly ReasonerMessage[]> {
    if (history.length === 0) return [];
    const instruction = this.opts.instruction ?? DEFAULT_INSTRUCTION;
    const transcript = history.map(transcriptLine).join("\n");
    const controller = new AbortController();
    let summary = "";
    for await (const part of this.summarizer.stream({
      userText: instruction,
      messages: [{ role: "user", content: `${instruction}\n\nConversation:\n${transcript}` }],
      signal: controller.signal,
    })) {
      if (part.type === "text-delta") {
        summary += part.text;
      } else if (part.type === "error") {
        throw part.cause;
      }
    }
    const trimmed = summary.trim();
    if (!trimmed) throw new Error("The summariser returned no summary");
    return [{ role: "system", content: trimmed }];
  }
}

function transcriptLine({ role, content, toolCallId, toolName, toolArgs }: ReasonerMessage): string {
  if (role === "assistant" && toolCallId) return `assistant called ${toolName ?? toolCallId}: ${JSON.stringify(toolArgs ?? {})}`;
  return `${role}${toolCallId ? ` (${toolName ?? toolCallId})` : ""}: ${content}`;
}

export function estimateHistoryTokens(history: readonly ReasonerMessage[]): number {
  let chars = 0;
  for (const message of history) chars += message.content.length;
  return Math.ceil(chars / 4);
}

export function safeCompactionBoundary(history: readonly ReasonerMessage[], desired: number): number {
  let boundary = Math.max(0, Math.min(desired, history.length));
  const pairs = new Map<string, { callIndex?: number; resultIndex?: number }>();
  history.forEach((message, index) => {
    if (message.toolCallId === undefined) return;
    const pair = pairs.get(message.toolCallId) ?? {};
    if (message.role === "assistant") pair.callIndex = index;
    if (message.role === "tool") pair.resultIndex = index;
    pairs.set(message.toolCallId, pair);
  });
  let changed = true;
  while (changed) {
    changed = false;
    for (const { callIndex, resultIndex } of pairs.values()) {
      if (callIndex === undefined || resultIndex === undefined) continue;
      const lo = Math.min(callIndex, resultIndex);
      const hi = Math.max(callIndex, resultIndex);
      if (boundary > lo && boundary <= hi) {
        boundary = lo;
        changed = true;
      }
    }
  }
  return boundary;
}
