import type { ReasonerMessage, ReasonerTurn, ReasoningPart } from "./reasoner.js";

interface ToolRun {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly toolArgs: Record<string, unknown>;
  result?: string;
}

export interface ReadTurnOptions {
  readonly signal: AbortSignal;
  readonly idleTimeoutMs?: number;
}

export interface ToolInterruptionOptions {
  readonly interruptibleTools?: readonly string[];
}

const DEFAULT_MAX_WAIT_MS = 30_000;
const UNKNOWN_OUTCOME =
  "OUTCOME_UNKNOWN: this was interrupted while it was running. It may or may not have taken effect. " +
  "Do not say that it was done or cancelled, and check before you do it again.";

export class ToolRuns {
  private readonly runsByTurn = new Map<string, ToolRun[]>();
  private readonly finishing = new Set<Promise<void>>();

  constructor(private readonly maxWaitMs: number = DEFAULT_MAX_WAIT_MS) {}

  get turnIds(): Iterable<string> {
    return this.runsByTurn.keys();
  }

  async *read(turnId: string, source: AsyncIterable<ReasoningPart>, options: ReadTurnOptions): AsyncGenerator<ReasoningPart> {
    const parts = source[Symbol.asyncIterator]();
    let next: Promise<IteratorResult<ReasoningPart>> | undefined;
    let isDone = false;
    try {
      for (;;) {
        options.signal.throwIfAborted();
        next = parts.next();
        const part = await orStopped(next, options);
        next = undefined;
        if (part.done) {
          isDone = true;
          return;
        }
        this.note(turnId, part.value);
        yield part.value;
      }
    } finally {
      if (!isDone) this.finish(turnId, parts, next);
    }
  }

  async finished(signal: AbortSignal): Promise<void> {
    if (this.finishing.size === 0) return;
    await orStopped(Promise.all(this.finishing), { signal });
  }

  messages(turnId: string): ReasonerMessage[] {
    return (this.runsByTurn.get(turnId) ?? []).flatMap(({ result, ...call }): ReasonerMessage[] => [
      { role: "assistant", content: "", ...call },
      { role: "tool", content: result ?? UNKNOWN_OUTCOME, toolCallId: call.toolCallId, toolName: call.toolName },
    ]);
  }

  forget(turnId: string): void {
    this.runsByTurn.delete(turnId);
  }

  clear(): void {
    this.runsByTurn.clear();
  }

  private note(turnId: string, part: ReasoningPart): void {
    const runs = this.runsByTurn.get(turnId) ?? [];
    if (part.type === "tool-call") {
      this.runsByTurn.set(turnId, [...runs, { toolCallId: part.toolId, toolName: part.toolName, toolArgs: part.args }]);
    }
    if (part.type === "tool-result") {
      for (const run of runs) if (run.toolCallId === part.toolId) run.result = part.result;
    }
  }

  private isRunning(turnId: string): boolean {
    return (this.runsByTurn.get(turnId) ?? []).some(({ result }) => result === undefined);
  }

  private finish(
    turnId: string,
    parts: AsyncIterator<ReasoningPart>,
    inFlight: Promise<IteratorResult<ReasoningPart>> | undefined,
  ): void {
    const readResults = async (): Promise<void> => {
      let next = inFlight;
      while (this.isRunning(turnId)) {
        const part = await (next ?? parts.next());
        next = undefined;
        if (part.done) return;
        this.note(turnId, part.value);
      }
    };
    const stopped = readResults()
      .catch(() => undefined)
      .finally(() => void parts.return?.()?.catch(() => undefined));
    if (!this.isRunning(turnId)) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const waited = Promise.race([
      stopped,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.maxWaitMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      this.finishing.delete(waited);
    });
    this.finishing.add(waited);
  }
}

export async function* finishStartedTools(
  turn: ReasonerTurn,
  stream: (turn: ReasonerTurn) => AsyncIterable<ReasoningPart>,
  { interruptibleTools = [] }: ToolInterruptionOptions = {},
): AsyncGenerator<ReasoningPart> {
  const running = new Set<string>();
  const controller = new AbortController();
  let isDone = false;
  const stopIfIdle = (): void => {
    if (turn.signal.aborted && running.size === 0) controller.abort(turn.signal.reason);
  };
  turn.signal.addEventListener("abort", stopIfIdle, { once: true });
  stopIfIdle();
  try {
    for await (const part of stream({ ...turn, signal: controller.signal })) {
      if (part.type === "tool-call" && !interruptibleTools.includes(part.toolName)) running.add(part.toolId);
      if (part.type === "tool-result") running.delete(part.toolId);
      yield part;
      stopIfIdle();
    }
    isDone = true;
  } finally {
    turn.signal.removeEventListener("abort", stopIfIdle);
    if (!isDone) controller.abort(turn.signal.reason);
  }
}

function orStopped<T>(work: Promise<T>, { signal, idleTimeoutMs }: ReadTurnOptions): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const settle = (end: () => void): void => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      end();
    };
    const onAbort = (): void => settle(() => reject(signal.reason));
    const timer =
      idleTimeoutMs === undefined
        ? null
        : setTimeout(
            () => settle(() => reject(new Error(`Reasoner stream idle timeout after ${String(idleTimeoutMs)}ms`))),
            idleTimeoutMs,
          );
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => settle(() => resolve(value)),
      (err: unknown) => settle(() => reject(err)),
    );
  });
}
