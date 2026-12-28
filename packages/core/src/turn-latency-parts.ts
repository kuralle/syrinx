export interface TurnLatencyPart {
  readonly name: "end_of_turn" | "model" | "tools" | "first_sentence" | "voice" | "unknown";
  readonly ms: number;
  readonly owner: string;
}

export interface TurnMilestones {
  readonly startMs: number;
  readonly endOfTurnMs?: number;
  readonly firstReplyTextMs?: number;
  readonly firstSentenceMs?: number;
  readonly firstAudioMs: number;
  readonly toolsMs?: number;
  readonly toolNames?: ReadonlySet<string>;
  readonly endOfTurnOwner: string;
}

export function turnLatencyParts(turn: TurnMilestones): TurnLatencyPart[] {
  const { firstReplyTextMs, firstSentenceMs, toolsMs = 0 } = turn;
  const isFiller =
    firstReplyTextMs !== undefined && firstSentenceMs !== undefined && firstReplyTextMs > firstSentenceMs;
  const steps = [
    { name: "end_of_turn", owner: turn.endOfTurnOwner, atMs: turn.endOfTurnMs },
    { name: "model", owner: "llm", atMs: isFiller ? firstSentenceMs : firstReplyTextMs },
    { name: "first_sentence", owner: "syrinx", atMs: firstSentenceMs },
    { name: "voice", owner: "tts", atMs: turn.firstAudioMs },
  ] as const;

  const parts: TurnLatencyPart[] = [];
  let fromMs = turn.startMs;
  let isPreviousKnown = true;
  for (const { name, owner, atMs } of steps) {
    const isKnown = atMs !== undefined && atMs <= turn.firstAudioMs;
    if (!isKnown || atMs < fromMs) {
      isPreviousKnown = isKnown;
      continue;
    }
    const ms = atMs - fromMs;
    fromMs = atMs;
    if (!isPreviousKnown) parts.push({ name: "unknown", ms, owner: "unknown" });
    else if (name === "model" && toolsMs > 0) {
      const spentInTools = Math.min(ms, toolsMs);
      parts.push({ name, ms: ms - spentInTools, owner });
      parts.push({ name: "tools", ms: spentInTools, owner: [...(turn.toolNames ?? [])].join(", ") });
    } else parts.push({ name, ms, owner });
    isPreviousKnown = true;
  }
  return parts.filter(({ ms }) => ms > 0);
}
