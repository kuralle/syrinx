import { categorizeLlmError, isRecoverable } from "./error-handler.js";
import * as make from "./packet-factories.js";
import { Route, type PipelineBus } from "./pipeline-bus.js";
import type { ComposedReasoner, Reasoner, ReasonerMessage, ReasonerPrewarmContext, ReasonerTurn, ReasoningPart } from "./reasoner.js";
import { RingBuffer } from "./ring-buffer.js";
import { appendVoiceText } from "./voice-text.js";

export interface TalkerThinkerOptions {
  readonly talker: Reasoner;
  readonly thinker: Reasoner;
  readonly directPrefix?: string;
  readonly thinkPrefix?: string;
  readonly bus?: PipelineBus;
  readonly contextId?: string;
}

export type TalkerThinkerRoute = "direct" | "think" | "unlabelled";

const DEFAULT_DIRECT_PREFIX = "DIRECT:";
const DEFAULT_THINK_PREFIX = "THINK:";

export const TALKER_THINKER_PROMPT_MIXIN = `Start every reply with exactly one routing label, then the words to speak.

${DEFAULT_DIRECT_PREFIX} when you can answer fully from this conversation: greetings, small talk, confirmations, clarifying questions, or repeating something already said. Follow the label with the complete answer.
${DEFAULT_THINK_PREFIX} when the answer needs a lookup, a tool, a calculation, a policy, or any fact you are not certain of. Follow the label with one short sentence that names what you are checking and ends with a full stop. Do not guess the answer and do not promise a result. A specialist continues speaking right after you.

Examples:
User: Thanks, that helps.
${DEFAULT_DIRECT_PREFIX} You're welcome. Anything else I can help with?
User: When is my order arriving?
${DEFAULT_THINK_PREFIX} Let me check the delivery status of your order.

Never mention the labels, and never write a label anywhere else in the reply.`;

export function createTalkerThinkerReasoner(opts: TalkerThinkerOptions): ComposedReasoner {
  const labels = resolveLabels(opts);
  return {
    async prewarm(ctx: ReasonerPrewarmContext): Promise<void> {
      await Promise.all([opts.talker.prewarm?.(ctx), opts.thinker.prewarm?.(ctx)]);
    },
    async prepare(userTextSoFar: string): Promise<void> {
      await Promise.all([opts.talker.prepare?.(userTextSoFar), opts.thinker.prepare?.(userTextSoFar)]);
    },
    async settle(heard: readonly ReasonerMessage[]): Promise<void> {
      await Promise.all([opts.talker.settle?.(heard), opts.thinker.settle?.(heard)]);
    },
    stream(turn: ReasonerTurn): AsyncIterable<ReasoningPart> {
      return new TalkerThinkerTurn(opts, labels, turn);
    },
  };
}

interface Labels {
  readonly direct: string;
  readonly think: string;
}

type LabelReading = { readonly route: TalkerThinkerRoute; readonly rest: string } | undefined;

function resolveLabels(opts: TalkerThinkerOptions): Labels {
  const direct = (opts.directPrefix ?? DEFAULT_DIRECT_PREFIX).trim();
  const think = (opts.thinkPrefix ?? DEFAULT_THINK_PREFIX).trim();
  if (!direct || !think || direct.startsWith(think) || think.startsWith(direct)) {
    throw new Error("createTalkerThinkerReasoner: directPrefix and thinkPrefix must be non-empty and distinguishable");
  }
  return { direct, think };
}

function readLabel(text: string, labels: Labels): LabelReading {
  const candidate = text.trimStart();
  if (candidate.startsWith(labels.think)) return { route: "think", rest: candidate.slice(labels.think.length) };
  if (candidate.startsWith(labels.direct)) return { route: "direct", rest: candidate.slice(labels.direct.length) };
  const undecided = labels.direct.startsWith(candidate) || labels.think.startsWith(candidate);
  return undecided ? undefined : { route: "unlabelled", rest: "" };
}

class PartFeed {
  private readonly parts = new RingBuffer<ReasoningPart>(Infinity);
  private readonly controller = new AbortController();
  private settled = false;
  private wake: () => void = () => undefined;

  constructor(reasoner: Reasoner, turn: ReasonerTurn) {
    void this.pump(reasoner, turn);
  }

  async next(): Promise<ReasoningPart | undefined> {
    while (!this.controller.signal.aborted) {
      const part = this.parts.shift();
      if (part) return part;
      if (this.settled) return undefined;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    return undefined;
  }

  cancel(reason?: unknown): void {
    this.controller.abort(reason);
    this.wake();
  }

  private async pump(reasoner: Reasoner, turn: ReasonerTurn): Promise<void> {
    const { signal } = this.controller;
    try {
      for await (const part of reasoner.stream({ ...turn, signal })) {
        if (signal.aborted) return;
        this.parts.push(part);
        this.wake();
      }
    } catch (err) {
      const cause = err instanceof Error ? err : new Error(String(err));
      this.parts.push({ type: "error", cause, recoverable: isRecoverable(categorizeLlmError(cause)) });
    } finally {
      this.settled = true;
      this.wake();
    }
  }
}

class TalkerThinkerTurn implements AsyncIterableIterator<ReasoningPart> {
  private readonly parts: AsyncGenerator<ReasoningPart>;
  private talker: PartFeed | undefined;
  private thinker: PartFeed | undefined;
  private spoken = "";
  private readonly cancel = (): void => {
    this.talker?.cancel(this.turn.signal.reason);
    this.thinker?.cancel(this.turn.signal.reason);
  };

  constructor(
    private readonly opts: TalkerThinkerOptions,
    private readonly labels: Labels,
    private readonly turn: ReasonerTurn,
  ) {
    this.parts = this.run();
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  next(): Promise<IteratorResult<ReasoningPart>> {
    return this.parts.next();
  }

  return(): Promise<IteratorResult<ReasoningPart>> {
    this.cancel();
    return this.parts.return(undefined);
  }

  private async *run(): AsyncGenerator<ReasoningPart> {
    if (this.turn.signal.aborted) return;
    this.turn.signal.addEventListener("abort", this.cancel, { once: true });
    try {
      if (!this.turn.resume && (yield* this.runTalker()) === "answered") return;
      if (this.turn.signal.aborted) return;
      yield* this.runThinker();
    } finally {
      this.turn.signal.removeEventListener("abort", this.cancel);
      this.cancel();
    }
  }

  private async *runTalker(): AsyncGenerator<ReasoningPart, "answered" | "hand_off"> {
    const talker = (this.talker = new PartFeed(this.opts.talker, this.turn));
    let route: TalkerThinkerRoute | undefined;
    let unread = "";

    for (let part = await talker.next(); part; part = await talker.next()) {
      switch (part.type) {
        case "text-delta": {
          let text = part.text;
          if (route === undefined) {
            unread += text;
            const reading = readLabel(unread, this.labels);
            if (!reading) break;
            route = reading.route;
            this.reportRoute(route);
            if (route !== "direct") this.startThinker();
            if (route === "unlabelled") {
              talker.cancel();
              return "hand_off";
            }
            text = reading.rest;
          }
          if (!this.spoken) text = text.trimStart();
          if (text) yield this.say(text);
          break;
        }
        case "finish":
          if (route !== "direct" || !this.spoken) return this.handOff(route);
          yield { ...part, text: this.spoken };
          return "answered";
        case "error":
          if (route !== "direct" || !this.spoken) return this.handOff(route);
          yield part;
          return "answered";
        case "suspended":
        case "blocked":
          yield part;
          return "answered";
        default:
          yield part;
      }
    }
    return route === "direct" && this.spoken ? "answered" : this.handOff(route);
  }

  private async *runThinker(): AsyncGenerator<ReasoningPart> {
    const thinker = this.startThinker();
    let joined = false;
    for (let part = await thinker.next(); part; part = await thinker.next()) {
      if (part.type === "finish") {
        yield { ...part, text: this.spoken };
        return;
      }
      if (part.type !== "text-delta") {
        yield part;
        continue;
      }
      const text = joined ? part.text : this.joinToLeadIn(part.text);
      if (!text) continue;
      joined = true;
      yield this.say(text);
    }
  }

  private handOff(route: TalkerThinkerRoute | undefined): "hand_off" {
    if (route === undefined && !this.turn.signal.aborted) this.reportRoute("unlabelled");
    return "hand_off";
  }

  private joinToLeadIn(text: string): string {
    const opening = text.trimStart();
    const joined = appendVoiceText(this.spoken, opening);
    const separator = joined.slice(this.spoken.length, joined.length - opening.trimEnd().length);
    return opening ? separator + opening : "";
  }

  private startThinker(): PartFeed {
    return (this.thinker ??= new PartFeed(this.opts.thinker, this.turn));
  }

  private say(text: string): ReasoningPart {
    this.spoken += text;
    return { type: "text-delta", text };
  }

  private reportRoute(route: TalkerThinkerRoute): void {
    this.opts.bus?.push(Route.Background, make.metric(this.opts.contextId ?? "", "talker_thinker.route", route));
  }
}
