import { readProceduresState, type RunState } from "@kuralle-agents/core";
import type { ReasonerMessage, ReasonerTurn } from "@kuralle-syrinx/core";
import type { KuralleRuntimeLike } from "./from-kuralle.js";

type SavedMessage = RunState["messages"][number];
type SpokenMessage = ReasonerMessage & { readonly role: "user" | "assistant" };

export interface FinishedToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly result: unknown;
}

interface RunTurn {
  readonly turnId: string | undefined;
  readonly epochBefore: number;
  readonly readBackBefore: ReadonlyMap<string, string | undefined>;
  readonly toolCalls: FinishedToolCall[];
  answered: boolean;
}

export class HeardConversation {
  private lastTurn: RunTurn | undefined;

  constructor(
    private readonly runtime: KuralleRuntimeLike,
    private readonly sessionId: string,
  ) {}

  async open(turn: ReasonerTurn): Promise<SavedMessage[]> {
    const heard = spokenMessages(turn.messages);
    const state = await this.load();
    const isSaved = state !== null && state.messages.length > 0;
    if (isSaved && turn.turnId !== undefined) await this.correct(state, heard, turn.turnId);
    this.lastTurn = {
      turnId: turn.turnId,
      epochBefore: state?.runEpoch ?? 0,
      readBackBefore: readBackHashes(state),
      toolCalls: [],
      answered: false,
    };
    return isSaved ? [] : heard.map(toSaved);
  }

  finishedTool(call: FinishedToolCall): void {
    this.lastTurn?.toolCalls.push(call);
  }

  answered(): void {
    if (this.lastTurn) this.lastTurn.answered = true;
  }

  async settle(heard: readonly ReasonerMessage[]): Promise<void> {
    if (this.lastTurn?.turnId === undefined) return;
    const state = await this.load();
    if (state) await this.correct(state, spokenMessages(heard));
  }

  private async load(): Promise<RunState | null> {
    if (!this.lastTurn && !(await this.runtime.getSession(this.sessionId))) return null;
    return this.runtime.getRunStore(this.sessionId).getRunState(this.sessionId);
  }

  private async correct(state: RunState, heard: readonly SpokenMessage[], openingTurnId?: string): Promise<void> {
    const messages = this.corrected(state, heard, openingTurnId);
    const isReadBackUndone = this.undoUnheardReadBack(state, heard);
    if (messages === state.messages && !isReadBackUndone) return;
    state.messages = messages;
    await this.runtime.getRunStore(this.sessionId).putRunState(state);
  }

  private undoUnheardReadBack(state: RunState, heard: readonly SpokenMessage[]): boolean {
    const last = this.lastTurn;
    if (!last) return false;
    const reply = heard.filter((message) => message.role === "assistant" && message.turnId === last.turnId);
    if (reply.length > 0 && !reply.some((message) => message.cutShort)) return false;
    let isUndone = false;
    for (const [id, procedure] of Object.entries(readProceduresState(state.state))) {
      const before = last.readBackBefore.get(id);
      if (procedure.summaryShownForHash === before) continue;
      procedure.summaryShownForHash = before;
      isUndone = true;
    }
    return isUndone;
  }

  private corrected(state: RunState, heard: readonly SpokenMessage[], openingTurnId: string | undefined): SavedMessage[] {
    const { messages } = state;
    const start = lastIndex(messages, (message) => message.role === "user");
    const last = this.lastTurn;
    if (!last) {
      const said = start < 0 ? undefined : messageText(messages[start]!);
      const match = lastIndex(heard, (message) => message.role === "user" && message.content === said);
      if (match >= 0) return withHeardReply(messages, start, heard.slice(match + 1));
      return heard.some((message) => message.role === "user") ? messages : append(messages, heard);
    }
    const match = lastIndex(heard, (message) => message.role === "user" && message.turnId === last.turnId);
    const neverOpened = (state.runEpoch ?? 0) === last.epochBefore;
    if (neverOpened) return match < 0 ? messages : append(messages, heard.slice(match));
    const unsavedWork = last.answered ? [] : last.toolCalls.flatMap(toolMessages);
    if (match >= 0) return withHeardReply(messages, start, heard.slice(match + 1), unsavedWork);
    if (openingTurnId === undefined || (openingTurnId === last.turnId && last.answered)) return messages;
    return withoutTurn(messages, start, unsavedWork);
  }
}

function readBackHashes(state: RunState | null): ReadonlyMap<string, string | undefined> {
  if (!state) return new Map();
  return new Map(
    Object.entries(readProceduresState(state.state)).map(([id, procedure]) => [id, procedure.summaryShownForHash]),
  );
}

function lastIndex<T>(items: readonly T[], matches: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (matches(items[index]!)) return index;
  return -1;
}

function withHeardReply(
  messages: SavedMessage[],
  start: number,
  heard: readonly SpokenMessage[],
  unsavedWork: SavedMessage[] = [],
): SavedMessage[] {
  if (start < 0) return messages;
  const reply = messages.slice(start + 1);
  const work = toolWork(reply);
  const isWorkSaved = work.length > 0 || unsavedWork.length === 0;
  if (isWorkSaved && sameWords(assistantText(reply), assistantText(heard.map(toSaved)))) return messages;
  return append([...messages.slice(0, start + 1), ...(isWorkSaved ? work : unsavedWork)], heard);
}

function withoutTurn(messages: SavedMessage[], start: number, unsavedWork: SavedMessage[]): SavedMessage[] {
  if (start < 0) return messages;
  const saved = toolWork(messages.slice(start + 1));
  const work = saved.length > 0 ? saved : unsavedWork;
  return work.length > 0 ? [...messages.slice(0, start + 1), ...work] : messages.slice(0, start);
}

function append(messages: SavedMessage[], heard: readonly SpokenMessage[]): SavedMessage[] {
  return heard.length === 0 ? messages : [...messages, ...heard.map(toSaved)];
}

function toolMessages({ toolCallId, toolName, input, result }: FinishedToolCall): SavedMessage[] {
  const value = JSON.parse(JSON.stringify(result ?? null));
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output: { type: "json", value } }] },
  ];
}

function toolWork(messages: readonly SavedMessage[]): SavedMessage[] {
  return messages.flatMap((message): SavedMessage[] => {
    if (message.role === "tool") return [message];
    if (message.role !== "assistant" || typeof message.content === "string") return [];
    if (!message.content.some((part) => part.type === "tool-call")) return [];
    return [{ ...message, content: message.content.filter((part) => part.type !== "text") }];
  });
}

function spokenMessages(messages: readonly ReasonerMessage[]): SpokenMessage[] {
  return messages.filter((message): message is SpokenMessage => message.role === "user" || message.role === "assistant");
}

function toSaved({ role, content }: SpokenMessage): SavedMessage {
  return { role, content };
}

function assistantText(messages: readonly SavedMessage[]): string {
  return messages
    .filter((message) => message.role === "assistant")
    .map(messageText)
    .join(" ");
}

function messageText({ content }: SavedMessage): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function sameWords(left: string, right: string): boolean {
  const words = (text: string): string => text.replace(/\s+/g, " ").trim();
  return words(left) === words(right);
}
