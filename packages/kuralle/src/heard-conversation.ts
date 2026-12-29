import type { RunState, Runtime } from "@kuralle-agents/core";
import type { ReasonerMessage, ReasonerTurn } from "@kuralle-syrinx/core";

type SavedMessage = RunState["messages"][number];
type SpokenMessage = ReasonerMessage & { readonly role: "user" | "assistant" };
type SavedConversation = Pick<Runtime, "getRunStore" | "correctTurn" | "appendHistory">;

interface RunTurn {
  readonly turnId: string;
  readonly started: Promise<unknown>;
  isAnswered: boolean;
}

export class HeardConversation {
  private lastTurn: RunTurn | undefined;

  constructor(private readonly sessionId: string) {}

  async open(saved: SavedConversation, turn: ReasonerTurn): Promise<SavedMessage[]> {
    const heard = spokenMessages(turn.messages);
    const state = await saved.getRunStore(this.sessionId).getRunState(this.sessionId);
    if (!state?.messages.length) return heard.map(toSaved);
    if (turn.turnId !== undefined) await this.correct(saved, heard, turn.turnId);
    return [];
  }

  started(turnId: string | undefined, started: Promise<unknown>): void {
    this.lastTurn = turnId === undefined ? undefined : { turnId, started, isAnswered: false };
  }

  answered(): void {
    if (this.lastTurn) this.lastTurn.isAnswered = true;
  }

  async settle(saved: SavedConversation, heard: readonly ReasonerMessage[]): Promise<void> {
    if (this.lastTurn) await this.correct(saved, spokenMessages(heard));
  }

  private async correct(
    saved: SavedConversation,
    heard: readonly SpokenMessage[],
    openingTurnId?: string,
  ): Promise<void> {
    const last = this.lastTurn;
    if (!last) return this.resume(saved, heard);

    const asked = lastIndex(heard, (message) => message.role === "user" && message.turnId === last.turnId);
    if (asked >= 0) {
      const reply = heard.slice(asked + 1);
      if (last.isAnswered && isWholeReply(reply, last.turnId)) return;
      if (await this.keepOnly(saved, last.turnId, reply)) return;
      if (await didStart(last)) return;
      return saved.appendHistory(this.sessionId, heard.slice(asked).map(toSaved), last.turnId);
    }
    const isStillOpen = openingTurnId === undefined || (openingTurnId === last.turnId && last.isAnswered);
    if (!isStillOpen) await saved.correctTurn(this.sessionId, last.turnId, { received: [], withdrawInput: true });
  }

  private async resume(saved: SavedConversation, heard: readonly SpokenMessage[]): Promise<void> {
    const asked = lastIndex(heard, (message) => message.role === "user");
    if (asked < 0 && heard.length > 0) await saved.appendHistory(this.sessionId, heard.map(toSaved));
    const turnId = heard[asked]?.turnId;
    if (turnId !== undefined) await this.keepOnly(saved, turnId, heard.slice(asked + 1));
  }

  private keepOnly(saved: SavedConversation, turnId: string, reply: readonly SpokenMessage[]): Promise<boolean> {
    return saved.correctTurn(this.sessionId, turnId, {
      received: reply.filter((message) => message.role === "assistant").map((message) => message.content),
      cutShort: reply.some((message) => message.cutShort),
    });
  }
}

function didStart(turn: RunTurn): Promise<boolean> {
  return turn.started.then(
    () => true,
    () => false,
  );
}

function isWholeReply(reply: readonly SpokenMessage[], turnId: string): boolean {
  return reply.length === 1 && reply[0]!.turnId === turnId && !reply[0]!.cutShort;
}

function lastIndex<T>(items: readonly T[], matches: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (matches(items[index]!)) return index;
  return -1;
}

function spokenMessages(messages: readonly ReasonerMessage[]): SpokenMessage[] {
  return messages.filter(
    (message): message is SpokenMessage =>
      message.role === "user" || (message.role === "assistant" && message.toolCallId === undefined),
  );
}

function toSaved({ role, content }: SpokenMessage): SavedMessage {
  return { role, content };
}
