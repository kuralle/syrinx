import type { ComposedReasoner, Reasoner, ReasonerTurn, ReasoningPart } from "@kuralle-syrinx/core";
import { recentConversation } from "./conversation.js";
import { findYes, guardsAbout, type Decide, type Finding, type Guard } from "./decide.js";

export interface GuardReasonerOptions {
  readonly decide: Decide;
  readonly guards: readonly Guard[];
  readonly timeoutMs?: number;
  readonly onFailure?: "allow" | "block";
  readonly failureMessage?: string;
}

type Step = IteratorResult<ReasoningPart>;

const CALLER_SAID = "Judge only `callerSaid`. `conversation` is what was said before, to help you understand it.";
const WARM_UP_TIMEOUT_MS = 5_000;
const DEFAULT_FAILURE_MESSAGE = "Sorry, I can't answer that right now.";

export function guardReasoner(reasoner: Reasoner, options: GuardReasonerOptions): ComposedReasoner {
  const guards = guardsAbout(CALLER_SAID, options.guards);

  const warmUpDecide = () =>
    findYes({ decide: options.decide, questions: guards, evidence: { conversation: [], callerSaid: "" }, timeoutMs: WARM_UP_TIMEOUT_MS });

  async function* stream(turn: ReasonerTurn): AsyncGenerator<ReasoningPart> {
    if (turn.resume || turn.userText.trim() === "") {
      yield* reasoner.stream(turn);
      return;
    }
    if (turn.signal.aborted) return;
    const reply = new HeldReply(reasoner, turn);
    try {
      const finding = await findYes({
        decide: options.decide,
        questions: guards,
        evidence: { conversation: recentConversation(turn.messages), callerSaid: turn.userText },
        timeoutMs: options.timeoutMs ?? 1_000,
        signal: turn.signal,
      });
      if (turn.signal.aborted) return;
      const blocked = blockedPart(finding, options);
      if (blocked) {
        reply.discard();
        yield blocked;
        return;
      }
      if (finding.type === "unknown") {
        yield { type: "control", name: "guardrail.check_failed", payload: { reason: finding.error.message } };
      }
      yield* reply.release();
    } finally {
      reply.close();
    }
  }

  return {
    stream,
    prewarm: async (context) => {
      await Promise.all([reasoner.prewarm?.(context), warmUpDecide()]);
    },
    prepare: async (userTextSoFar) => reasoner.prepare?.(userTextSoFar),
    settle: async (heard) => reasoner.settle?.(heard),
  };
}

function blockedPart(finding: Finding<Guard>, options: GuardReasonerOptions): ReasoningPart | undefined {
  if (finding.type === "yes") {
    const { question, probability } = finding;
    return { type: "blocked", userFacingMessage: question.message, payload: { guard: question.name, probability } };
  }
  if (finding.type === "unknown" && options.onFailure === "block") {
    return {
      type: "blocked",
      userFacingMessage: options.failureMessage ?? DEFAULT_FAILURE_MESSAGE,
      payload: { reason: finding.error.message },
    };
  }
  return undefined;
}

class HeldReply {
  private readonly stopped = new AbortController();
  private readonly signal: AbortSignal;
  private readonly parts: AsyncIterator<ReasoningPart>;
  private readonly held: Promise<Step>[] = [];
  private isHolding = true;

  constructor(reasoner: Reasoner, turn: ReasonerTurn) {
    this.signal = AbortSignal.any([turn.signal, this.stopped.signal]);
    this.parts = reasoner.stream({ ...turn, signal: this.signal })[Symbol.asyncIterator]();
    this.readAhead().catch(() => undefined);
  }

  async *release(): AsyncGenerator<ReasoningPart> {
    this.isHolding = false;
    const cancelled = new Promise<Step>((resolve) => {
      this.signal.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
    });
    while (!this.signal.aborted) {
      const step = await Promise.race([this.held.shift() ?? this.parts.next(), cancelled]);
      if (step.done) return;
      yield step.value;
    }
  }

  discard(): void {
    this.stopped.abort();
    this.close();
  }

  close(): void {
    this.isHolding = false;
    this.parts.return?.().catch(() => undefined);
  }

  private async readAhead(): Promise<void> {
    while (this.isHolding) {
      const step = this.parts.next();
      step.catch(() => undefined);
      this.held.push(step);
      if ((await step).done) return;
    }
  }
}
