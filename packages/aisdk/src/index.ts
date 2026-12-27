import type { PipelineBus } from "@kuralle-syrinx/core";
import {
  RetryError,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from "ai";
import {
  readPositiveInteger,
  Route,
  type VoicePlugin,
  type PluginConfig,
  type Reasoner,
  type ReasonerMessage,
  type ReasonerPrewarmContext,
  type ReasonerSessionStore,
  type ReasonerTurn,
  type TtsWordTimestamp,
  type IncrementalUnitId,
  categorizeLlmError,
  isRecoverable,
  readRetryConfig,
  waitForRetryDelay,
  ErrorCategory,
  type RetryConfig,
  InMemoryIuLedger,
  type IuLedger,
  type TranscriptViews,
  type SttInterimPacket,
  type SttResultPacket,
  type HistoryCompactor,
  estimateHistoryTokens,
  safeCompactionBoundary,
  TURN_COMPLETION_PROMPT_MIXIN,
  TurnCompletionStreamFilter,
  type TurnCompletionTag,
} from "@kuralle-syrinx/core";

export {
  fromAiSdkAgent,
  fromStreamText,
  fromStreamFactory,
  type AiSdkAgentLike,
  type StreamTextConfig,
} from "./from-ai-sdk.js";

export type AISDKBridgeTools = ToolSet;
export type AISDKStreamFactory = (request: {
  userText: string;
  signal: AbortSignal;
  messages: ModelMessage[];
}) => AsyncGenerator<TextStreamPart<ToolSet>>;

export interface RunPointer {
  readonly runId: string;
}

export interface RunStore {
  save(contextId: string, runId: string): void | Promise<void>;
  takePending(contextId: string): RunPointer | null | Promise<RunPointer | null>;
  discard(contextId: string): void | Promise<void>;
}

interface SpeculativeHold {
  buffered: Array<() => void>;
}

type HistoryMessage = { role: "system" | "user" | "assistant" | "tool"; content: string; toolCallId?: string };

export interface HistoryCompactionOptions {
  readonly compactor: HistoryCompactor;
  readonly highWaterTokens?: number;
  readonly retainMessages?: number;
}

export interface TurnCompletionTaggingOptions {
  readonly enabled: boolean;
  readonly shortWaitMs?: number;
  readonly longWaitMs?: number;
  readonly injectPromptMixin?: boolean;
}

export interface ReasoningBridgeOptions {
  readonly runStore?: RunStore;
  readonly onResumeConflict?: "restart" | "replay";
  readonly sessionStore?: ReasonerSessionStore;
  readonly sessionId?: string;
  readonly historyCompaction?: HistoryCompactionOptions;
  readonly speculative?: boolean;
  readonly turnCompletionTagging?: TurnCompletionTaggingOptions;
}

interface TurnRun {
  readonly hold?: SpeculativeHold;
  readonly controller?: AbortController;
  readonly iuId?: IncrementalUnitId;
  readonly absorbedContextIds?: readonly string[];
  readonly bypassTagging?: boolean;
}

interface HeldTurn {
  readonly contextId: string;
  readonly userText: string;
  readonly absorbedContextIds: readonly string[];
  readonly waitMs: number;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_SHORT_WAIT_MS = 5_000;
const DEFAULT_LONG_WAIT_MS = 10_000;

export class ReasoningBridge implements VoicePlugin {
  private bus: PipelineBus | null = null;
  private timeoutMs: number = 30_000;
  private prewarmTimeoutMs: number = 10_000;
  private maxHistoryTurns: number = 12;
  private history: HistoryMessage[] = [];
  private compactionInFlight = false;
  private readonly transientContextMessages = new Set<{
    role: "system";
    content: string;
  }>();
  private activeGeneration: { contextId: string; controller: AbortController } | null = null;
  private preparedText = "";
  private speculativeDraft: {
    contextId: string;
    userText: string;
    controller: AbortController;
    hold: SpeculativeHold;
    id: IncrementalUnitId;
  } | null = null;
  private heldTurn: HeldTurn | null = null;
  private iuLedger!: InMemoryIuLedger;
  private boundLedger: InMemoryIuLedger | null = null;
  private sessionOwnsSegmentation = false;
  private transcriptViews: TranscriptViews | null = null;
  private readonly epochByContext = new Map<string, number>();
  private turnEpochCounter = 0;
  private retryConfig: RetryConfig = readRetryConfig({});
  private disposers: Array<() => void> = [];
  private spokenByContext = new Map<string, string>();
  private turnUserText = new Map<string, string>();
  private turnUserCommittedByContext = new Map<string, string>();
  private turnUserLiveByContext = new Map<string, string>();
  private assistantMsgByContext = new Map<string, { role: "assistant"; content: string }>();
  private wordTimestampsByContext = new Map<string, TtsWordTimestamp[]>();
  private playedOutMsByContext = new Map<string, number>();

  constructor(
    private readonly reasoner: Reasoner,
    private readonly opts: ReasoningBridgeOptions = {},
  ) {
    if (this.opts.onResumeConflict === "replay") {
      throw new Error("onResumeConflict 'replay' not yet supported — use 'restart'");
    }
  }

  get speculative(): boolean {
    return this.opts.speculative === true;
  }

  injectContext(text: string): void {
    const message = { role: "system" as const, content: text };
    this.history.push(message);
    this.transientContextMessages.add(message);
  }

  bindIuLedger(ledger: IuLedger): void {
    this.boundLedger = ledger as InMemoryIuLedger;
    this.sessionOwnsSegmentation = true;
  }

  bindTranscriptViews(views: TranscriptViews): void {
    this.transcriptViews = views;
  }

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.bus = bus;
    if (this.boundLedger) {
      this.iuLedger = this.boundLedger;
    } else {
      this.iuLedger = new InMemoryIuLedger((a) => {
        const detail =
          a.kind === "terminal_op"
            ? `${a.op} on ${a.state} IU`
            : `${a.op} on unknown IU`;
        this.bus?.push(Route.Background, {
          kind: "llm.error",
          contextId: a.id.contextId,
          timestampMs: Date.now(),
          component: "iu_ledger",
          category: ErrorCategory.InternalFault,
          cause: new Error(`iu_ledger anomaly: ${a.kind} ${detail}`),
          isRecoverable: true,
        });
      });
      this.sessionOwnsSegmentation = false;
    }
    this.timeoutMs = readPositiveInteger(config["timeout_ms"], 30_000);
    this.prewarmTimeoutMs = readPositiveInteger(config["prewarm_timeout_ms"], 10_000);
    this.maxHistoryTurns = readPositiveInteger(config["max_history_turns"], 12);
    this.retryConfig = readRetryConfig(config);

    if (this.opts.sessionStore && this.opts.sessionId) {
      const stored = await this.opts.sessionStore.load(this.opts.sessionId);
      this.history = stored.map((message) => ({ ...message }));
    }

    this.disposers.push(
      bus.on("eos.turn_complete", async (pkt: unknown) => {
        const eos = pkt as { text: string; contextId: string };
        const held = this.releaseHeldTurn();
        if (held) {
          this.discardDraft();
          const userText = this.mergeHeldTurn(held, eos.contextId, eos.text);
          const absorbedContextIds = [...held.absorbedContextIds, held.contextId];
          await this.processTurn(userText, eos.contextId, { absorbedContextIds });
          return;
        }
        const draft = this.speculativeDraft;
        if (
          draft &&
          draft.contextId === eos.contextId &&
          draft.userText === eos.text &&
          !draft.controller.signal.aborted &&
          (this.iuLedger.get(draft.id)?.state === "hypothesized" ||
            this.iuLedger.get(draft.id)?.state === "committed")
        ) {
          if (this.iuLedger.get(draft.id)?.state === "hypothesized") {
            this.iuLedger.commit(draft.id);
          }
          this.speculativeDraft = null;
          this.metric(eos.contextId, "speculative.draft_promoted");
          for (const flush of draft.hold.buffered.splice(0)) flush();
          return;
        }
        this.discardDraft();
        await this.processTurn(eos.text, eos.contextId);
      }, { concurrent: true }),

      bus.on("llm.done", (pkt: unknown) => {
        if (!this.sessionOwnsSegmentation || !this.transcriptViews) return;
        const done = pkt as { contextId: string };
        this.maybeCompactHistory(done.contextId);
        this.trimHistory();
        this.persistHistory();
      }),

      bus.on("tts.text", (pkt: unknown) => {
        const t = pkt as { contextId: string; text: string };
        this.spokenByContext.set(t.contextId, (this.spokenByContext.get(t.contextId) ?? "") + t.text);
      }),

      bus.on("tts.word_timestamps", (pkt: unknown) => {
        const t = pkt as { contextId: string; words: TtsWordTimestamp[] };
        const existing = this.wordTimestampsByContext.get(t.contextId);
        if (existing) {
          for (const w of t.words) existing.push(w);
        } else {
          this.wordTimestampsByContext.set(t.contextId, [...t.words]);
        }
      }),

      bus.on("tts.playout_progress", (pkt: unknown) => {
        const p = pkt as { contextId: string; playedOutMs: number };
        this.playedOutMsByContext.set(p.contextId, p.playedOutMs);
      }),

      bus.on("interrupt.llm", (pkt: unknown) => {
        const contextId = (pkt as { contextId: string }).contextId;
        if (this.speculativeDraft?.contextId === contextId) this.discardDraft();
        if (this.heldTurn?.contextId === contextId) this.releaseHeldTurn();
        if (this.activeGeneration?.contextId === contextId) {
          this.activeGeneration.controller.abort();
          this.activeGeneration = null;
        }
        this.commitInterruptedHistory(contextId);
        if (this.opts.runStore && this.opts.onResumeConflict !== "replay") {
          void Promise.resolve(this.opts.runStore.discard(contextId)).catch(() => undefined);
        }
      }),

      bus.on("stt.interim", (pkt: unknown) => {
        const interim = pkt as SttInterimPacket;
        this.turnUserLiveByContext.set(interim.contextId, interim.text.trim());
        this.prepareReply(interim.contextId);
        this.extendHeldTurn();
      }),

      bus.on("vad.speech_started", () => this.extendHeldTurn()),
      bus.on("vad.speech_ended", () => this.extendHeldTurn()),

      bus.on("stt.result", (pkt: unknown) => {
        const result = pkt as SttResultPacket;
        this.appendTurnUserCommitted(result.contextId, result.text);
        this.turnUserLiveByContext.delete(result.contextId);
        this.prepareReply(result.contextId);
      }),
    );

    if (this.opts.speculative) {
      this.disposers.push(
        bus.on("eos.interim", async (pkt: unknown) => {
          const interim = pkt as { text?: string; contextId: string };
          const text = (interim.text ?? "").trim();
          if (!text || this.heldTurn) return;
          await this.runDraft(text, interim.contextId);
        }, { concurrent: true }),
        bus.on("eos.retracted", (pkt: unknown) => {
          const contextId = (pkt as { contextId: string }).contextId;
          if (this.speculativeDraft?.contextId === contextId) this.discardDraft();
        }),
      );
    }
  }

  private prepareReply(contextId: string): void {
    const text = this.effectiveTurnUserText(contextId, "");
    if (!text || text === this.preparedText) return;
    this.preparedText = text;
    this.reasoner.prepare?.(text).catch((err: unknown) => this.metric(contextId, "llm.prepare_failed", String(err)));
  }

  private async runDraft(userText: string, contextId: string): Promise<void> {
    this.discardDraft();
    this.metric(contextId, "speculative.draft_started");
    const id = this.iuIdFor(contextId);
    if (!this.sessionOwnsSegmentation || !this.iuLedger.get(id)) {
      this.iuLedger.add({ id, kind: "user_turn", state: "hypothesized" });
    }
    const controller = new AbortController();
    const hold: SpeculativeHold = { buffered: [] };
    this.speculativeDraft = { contextId, userText, controller, hold, id };
    await this.processTurn(userText, contextId, { hold, controller, iuId: id });
  }

  private iuIdFor(contextId: string): IncrementalUnitId {
    let epoch = this.epochByContext.get(contextId);
    if (epoch === undefined) {
      epoch = ++this.turnEpochCounter;
      this.epochByContext.set(contextId, epoch);
    }
    return { contextId, iuId: contextId, epoch };
  }

  private assistantIuIdFor(contextId: string): IncrementalUnitId {
    let epoch = this.epochByContext.get(contextId);
    if (epoch === undefined) {
      epoch = ++this.turnEpochCounter;
      this.epochByContext.set(contextId, epoch);
    }
    return { contextId, iuId: `${contextId}#assistant`, epoch };
  }

  private discardDraft(): void {
    const draft = this.speculativeDraft;
    if (!draft) return;
    this.speculativeDraft = null;
    const committed = this.iuLedger.get(draft.id)?.state === "committed";
    if (!committed) {
      this.metric(draft.contextId, "speculative.draft_discarded");
      this.iuLedger.revoke(draft.id);
      draft.controller.abort();
    }
  }

  private holdTurn(
    contextId: string,
    userText: string,
    tag: Exclude<TurnCompletionTag, "complete">,
    absorbedContextIds: readonly string[],
  ): void {
    this.releaseHeldTurn();
    const tagging = this.opts.turnCompletionTagging;
    const short = tag === "incomplete_short";
    const waitMs = short
      ? (tagging?.shortWaitMs ?? DEFAULT_SHORT_WAIT_MS)
      : (tagging?.longWaitMs ?? DEFAULT_LONG_WAIT_MS);
    this.metric(contextId, "turn.held_by_llm", short ? "short" : "long");
    this.heldTurn = { contextId, userText, absorbedContextIds, waitMs, timer: this.armHoldTimer(waitMs) };
  }

  private armHoldTimer(waitMs: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => void this.answerHeldTurn(), waitMs);
  }

  private extendHeldTurn(): void {
    if (!this.heldTurn) return;
    clearTimeout(this.heldTurn.timer);
    this.heldTurn.timer = this.armHoldTimer(this.heldTurn.waitMs);
  }

  private releaseHeldTurn(): HeldTurn | null {
    const held = this.heldTurn;
    this.heldTurn = null;
    if (held) clearTimeout(held.timer);
    return held;
  }

  private async answerHeldTurn(): Promise<void> {
    const held = this.releaseHeldTurn();
    if (!held) return;
    const { contextId, userText, absorbedContextIds } = held;
    this.metric(contextId, "turn.hold_expired");
    try {
      await this.processTurn(userText, contextId, { absorbedContextIds, bypassTagging: true });
    } catch (err) {
      const category = categorizeLlmError(err);
      this.bus?.push(Route.Critical, {
        kind: "llm.error",
        contextId,
        timestampMs: Date.now(),
        component: "llm" as const,
        category,
        cause: err instanceof Error ? err : new Error(String(err)),
        isRecoverable: isRecoverable(category),
      });
    }
  }

  private mergeHeldTurn(held: HeldTurn, contextId: string, text: string): string {
    const next = this.effectiveTurnUserText(contextId, text);
    const sameContext = held.contextId === contextId;
    const merged =
      sameContext && next.startsWith(held.userText) ? next : [held.userText, next].filter(Boolean).join(" ");
    if (!sameContext) this.clearTurnState(held.contextId);
    this.turnUserCommittedByContext.set(contextId, merged);
    this.turnUserLiveByContext.delete(contextId);
    return merged;
  }

  private metric(contextId: string, name: string, value = "1"): void {
    this.bus?.push(Route.Background, {
      kind: "metric.conversation",
      contextId,
      timestampMs: Date.now(),
      name,
      value,
    });
  }

  private async processTurn(
    userText: string,
    contextId: string,
    run: TurnRun = {},
  ): Promise<void> {
    if (!this.bus) return;
    const { hold, iuId, absorbedContextIds = [] } = run;

    const effectiveUserText = this.effectiveTurnUserText(contextId, userText);
    this.turnUserText.set(contextId, effectiveUserText);
    this.preparedText = "";
    userText = effectiveUserText;

    this.activeGeneration?.controller.abort();
    const controller = run.controller ?? new AbortController();
    this.activeGeneration = { contextId, controller };
    const aid = this.assistantIuIdFor(contextId);
    if (!this.sessionOwnsSegmentation || !this.iuLedger.get(aid)) {
      this.iuLedger.add({ id: aid, kind: "assistant_response", state: "hypothesized" });
    }
    const signal = controller.signal;

    const isBuffering = (): boolean =>
      hold !== undefined &&
      iuId !== undefined &&
      this.iuLedger.get(iuId)?.state !== "committed";
    const push = <T extends Parameters<PipelineBus["push"]>[1]>(route: Route, packet: T): void => {
      if (isBuffering()) {
        if ((packet as { kind?: string }).kind === "llm.error" && iuId) this.iuLedger.revoke(iuId);
        hold!.buffered.push(() => this.bus?.push(route, packet));
        return;
      }
      this.bus?.push(route, packet);
    };
    const defer = (fn: () => void): void => {
      if (isBuffering()) hold!.buffered.push(fn);
      else fn();
    };

    const tagging = run.bypassTagging ? undefined : this.opts.turnCompletionTagging;
    let reply = "";
    let emittedDelta = false;
    let committed = false;
    let keepTurnState = false;
    let grounded = false;
    let passStartedMs = 0;
    let passTtftRecorded = false;
    const recordPassTtft = (): void => {
      if (passTtftRecorded) return;
      passTtftRecorded = true;
      const firstOutputMs = Date.now();
      push(Route.Main, {
        kind: "metric.conversation",
        contextId,
        timestampMs: firstOutputMs,
        name: "llm.pass_ttft_ms",
        value: String(firstOutputMs - passStartedMs),
      });
    };

    const queryStartedMs = Date.now();
    push(Route.Background, {
      kind: "delegate.query",
      contextId,
      timestampMs: queryStartedMs,
      query: userText,
    });

    try {
      for (let attempt = 1; attempt <= this.retryConfig.maxAttempts; attempt += 1) {
        grounded = false;
        passStartedMs = Date.now();
        passTtftRecorded = false;
        push(Route.Main, {
          kind: "metric.conversation",
          contextId,
          timestampMs: passStartedMs,
          name: "llm.call_started",
          value: "1",
        });
        try {
          const pending = this.opts.runStore && !hold
            ? await Promise.resolve(this.opts.runStore.takePending(contextId))
            : null;
          const resuming = pending !== null;
          const tagged = tagging?.enabled === true && !resuming;
          let filter = tagged ? new TurnCompletionStreamFilter() : null;
          const history = this.reasonerMessages(contextId, userText, absorbedContextIds);
          const messages =
            tagged && tagging.injectPromptMixin !== false
              ? [{ role: "system" as const, content: TURN_COMPLETION_PROMPT_MIXIN }, ...history]
              : history;
          const turn: ReasonerTurn = pending
            ? { userText, messages, signal, resume: { runId: pending.runId, data: userText } }
            : { userText, messages, signal };
          const emitText = (text: string): void => {
            if (text === "") return;
            reply += text;
            emittedDelta = true;
            push(Route.Main, { kind: "llm.delta", contextId, timestampMs: Date.now(), text });
          };

          let finishReason: "stop" | "tool" | "length" | null = null;

          for await (const part of withStreamIdleTimeout(this.reasoner.stream(turn), this.timeoutMs, signal)) {
            if (signal.aborted) return;
            switch (part.type) {
              case "text-delta": {
                recordPassTtft();
                if (!filter) {
                  emitText(part.text);
                  break;
                }
                const { tag, emit } = filter.push(part.text);
                if (tag && tag !== "complete" && !emittedDelta) {
                  if (!isBuffering()) this.holdTurn(contextId, userText, tag, absorbedContextIds);
                  keepTurnState = true;
                  controller.abort();
                  return;
                }
                emitText(emit);
                break;
              }
              case "tool-call":
                recordPassTtft();
                push(Route.Main, {
                  kind: "llm.tool_call",
                  contextId,
                  timestampMs: Date.now(),
                  toolId: part.toolId,
                  toolName: part.toolName,
                  toolArgs: part.args,
                });
                break;
              case "tool-result":
                grounded = true;
                if (filter) filter = new TurnCompletionStreamFilter();
                push(Route.Main, {
                  kind: "llm.tool_result",
                  contextId,
                  timestampMs: Date.now(),
                  toolId: part.toolId,
                  toolName: part.toolName,
                  result: part.result,
                });
                passStartedMs = Date.now();
                passTtftRecorded = false;
                push(Route.Main, {
                  kind: "metric.conversation",
                  contextId,
                  timestampMs: passStartedMs,
                  name: "llm.call_started",
                  value: "1",
                });
                break;
              case "control":
                push(Route.Background, {
                  kind: "delegate.result",
                  contextId,
                  timestampMs: Date.now(),
                  query: userText,
                  answer: reply,
                  durationMs: Date.now() - queryStartedMs,
                  grounded,
                  control: {
                    name: part.name,
                    payload: part.payload,
                  },
                });
                break;
              case "stage-timing":
                push(Route.Main, {
                  kind: "metric.conversation",
                  contextId,
                  timestampMs: Date.now(),
                  name: `reasoner.${part.stage}_ms`,
                  value: String(Math.round(part.durationMs)),
                });
                break;
              case "client-message":
                push(Route.Main, {
                  kind: "llm.client_message",
                  contextId,
                  timestampMs: Date.now(),
                  payload: part.payload,
                });
                break;
              case "blocked": {
                if (signal.aborted) return;
                const safeMessage = part.userFacingMessage;
                const blockedMs = Date.now();
                push(Route.Main, {
                  kind: "llm.delta",
                  contextId,
                  timestampMs: blockedMs,
                  text: safeMessage,
                });
                push(Route.Main, {
                  kind: "llm.done",
                  contextId,
                  timestampMs: blockedMs,
                  text: safeMessage,
                });
                push(Route.Background, {
                  kind: "delegate.result",
                  contextId,
                  timestampMs: blockedMs,
                  query: userText,
                  answer: safeMessage,
                  durationMs: blockedMs - queryStartedMs,
                  grounded,
                  blocked: {
                    userFacingMessage: safeMessage,
                    payload: part.payload,
                  },
                });
                defer(() => this.rememberTurn(userText, safeMessage, contextId));
                committed = true;
                return;
              }
              case "error":
                throw part.cause;
              case "finish":
                push(Route.Background, {
                  kind: "metric.conversation",
                  contextId,
                  timestampMs: Date.now(),
                  name: "llm.finish_reason",
                  value: part.reason,
                });
                if (part.usage) {
                  push(Route.Background, {
                    kind: "usage.recorded",
                    contextId,
                    timestampMs: Date.now(),
                    stage: "llm",
                    ...part.usage,
                  });
                }
                finishReason = part.reason;
                break;
              case "suspended": {
                if (part.prompt && !emittedDelta) {
                  push(Route.Main, {
                    kind: "llm.delta",
                    contextId,
                    timestampMs: Date.now(),
                    text: part.prompt,
                  });
                  reply += part.prompt;
                }
                if (signal.aborted) return;
                push(Route.Main, {
                  kind: "llm.done",
                  contextId,
                  timestampMs: Date.now(),
                  text: reply,
                });
                defer(() => this.rememberTurn(userText, reply, contextId));
                push(Route.Background, {
                  kind: "reasoning.suspended",
                  contextId,
                  timestampMs: Date.now(),
                  runId: part.runId,
                  prompt: part.prompt,
                  payload: part.payload,
                });
                if (this.opts.runStore) {
                  const store = this.opts.runStore;
                  const runId = part.runId;
                  if (isBuffering()) {
                    hold!.buffered.push(() => void Promise.resolve(store.save(contextId, runId)).catch(() => undefined));
                  } else {
                    await Promise.resolve(store.save(contextId, runId));
                  }
                }
                committed = true;
                return;
              }
            }
          }

          if (filter) emitText(filter.finish().emit);

          if (finishReason !== "stop" && finishReason !== "length") {
            if (signal.aborted) return;
            push(Route.Critical, {
              kind: "llm.error",
              contextId,
              timestampMs: Date.now(),
              component: "llm" as const,
              category: ErrorCategory.InternalFault,
              cause: new Error(`AI SDK turn ended on finishReason "${finishReason ?? "null"}"`),
              isRecoverable: true,
            });
            return;
          }
          if (finishReason === "length") {
            push(Route.Background, {
              kind: "metric.conversation",
              contextId,
              timestampMs: Date.now(),
              name: "llm.finish_length_truncated",
              value: "1",
            });
          }

          if (signal.aborted) return;

          const answeredMs = Date.now();
          push(Route.Main, {
            kind: "llm.done",
            contextId,
            timestampMs: answeredMs,
            text: reply,
          });
          push(Route.Background, {
            kind: "delegate.result",
            contextId,
            timestampMs: answeredMs,
            query: userText,
            answer: reply,
            durationMs: answeredMs - queryStartedMs,
            grounded,
          });
          defer(() => this.rememberTurn(userText, reply, contextId));
          if (this.opts.runStore && resuming) {
            await Promise.resolve(this.opts.runStore.discard(contextId));
          }
          committed = true;
          return;
        } catch (err) {
          if (signal.aborted) return;
          const category = categorizeLlmError(err);
          const recoverable = isRecoverable(category);
          if (!recoverable || emittedDelta || RetryError.isInstance(err) || attempt >= this.retryConfig.maxAttempts) {
            push(Route.Critical, {
              kind: "llm.error",
              contextId,
              timestampMs: Date.now(),
              component: "llm" as const,
              category,
              cause: err instanceof Error ? err : new Error(String(err)),
              isRecoverable: recoverable,
            });
            return;
          }

          push(Route.Background, {
            kind: "metric.conversation",
            contextId,
            timestampMs: Date.now(),
            name: "llm.retry",
            value: String(attempt + 1),
          });
          await waitForRetryDelay(attempt, this.retryConfig, signal);
        }
      }
    } finally {
      if (this.activeGeneration?.controller === controller) {
        this.activeGeneration = null;
      }
      if (!committed && !keepTurnState) this.clearTurnState(contextId);
    }
  }

  async prewarm(): Promise<void> {
    if (!this.reasoner.prewarm) return;
    const ctx: ReasonerPrewarmContext = {
      sessionId: this.opts.sessionId ?? "",
      systemPrompt: this.history.find((message) => message.role === "system")?.content,
      seedMessages: this.seedMessagesForPrewarm(),
    };
    await withPrewarmTimeout(this.reasoner.prewarm(ctx), this.prewarmTimeoutMs);
  }

  async close(): Promise<void> {
    this.discardDraft();
    this.releaseHeldTurn();
    this.activeGeneration?.controller.abort();
    this.activeGeneration = null;
    for (const dispose of this.disposers.splice(0)) dispose();
    this.spokenByContext.clear();
    this.turnUserText.clear();
    this.turnUserCommittedByContext.clear();
    this.turnUserLiveByContext.clear();
    this.assistantMsgByContext.clear();
    this.wordTimestampsByContext.clear();
    this.playedOutMsByContext.clear();
    this.transientContextMessages.clear();
    this.bus = null;
  }

  private seedMessagesForPrewarm(): readonly ReasonerMessage[] {
    return this.history.filter(
      (message) =>
        !this.transientContextMessages.has(message as { role: "system"; content: string }),
    );
  }

  private rememberTurn(userText: string, assistantText: string, contextId: string): void {
    const resolvedUserText = this.effectiveTurnUserText(contextId, userText);
    if (!this.sessionOwnsSegmentation || !this.transcriptViews) {
      const assistantMsg = { role: "assistant" as const, content: assistantText };
      this.history.push({ role: "user", content: resolvedUserText }, assistantMsg);
      this.assistantMsgByContext.set(contextId, assistantMsg);
      if (!this.sessionOwnsSegmentation) {
        this.iuLedger.commit(this.assistantIuIdFor(contextId));
      }
      this.maybeCompactHistory(contextId);
      this.trimHistory();
      this.persistHistory();
      return;
    }
    if (!this.sessionOwnsSegmentation) {
      this.iuLedger.commit(this.assistantIuIdFor(contextId));
    }
  }

  private reasonerMessages(
    contextId: string,
    userText: string,
    absorbedContextIds: readonly string[],
  ): readonly ReasonerMessage[] {
    if (this.sessionOwnsSegmentation && this.transcriptViews) {
      const system = this.history.filter((message) => message.role === "system");
      const priorFromLedger = this.transcriptViews
        .committedTranscript()
        .filter((message) => ![contextId, ...absorbedContextIds].some((id) => message.iuId.startsWith(`${id}:`)))
        .map((message) => ({
          role: message.role,
          content: message.text,
        }));
      if (priorFromLedger.length > 0) {
        return [...system, ...priorFromLedger];
      }
      const durable = this.history.filter(
        (message) => !this.transientContextMessages.has(message as { role: "system"; content: string }),
      );
      return [
        ...system,
        ...durable.filter((message) => !(message.role === "user" && message.content === userText)),
      ];
    }
    return this.history;
  }

  private persistedMessages(): readonly ReasonerMessage[] {
    if (this.sessionOwnsSegmentation && this.transcriptViews) {
      return this.transcriptViews.committedTranscript().map((message) => ({
        role: message.role,
        content: message.text,
      }));
    }
    return this.history.filter(
      (message) => !this.transientContextMessages.has(message as { role: "system"; content: string }),
    );
  }

  private persistHistory(): void {
    const store = this.opts.sessionStore;
    const sessionId = this.opts.sessionId;
    if (!store || !sessionId) return;
    try {
      void Promise.resolve(
        store.save(
          sessionId,
          this.persistedMessages().map((message) => ({ ...message })),
        ),
      ).catch(
        () => undefined,
      );
    } catch {
    }
  }

  private computeSpokenPrefix(contextId: string): string {
    const words = this.wordTimestampsByContext.get(contextId);
    const playedOutMs = this.playedOutMsByContext.get(contextId);
    if (words && words.length > 0 && playedOutMs !== undefined && playedOutMs > 0) {
      const heard = words.filter((w) => w.endMs <= playedOutMs);
      return heard.map((w) => w.word).join(" ");
    }
    return (this.spokenByContext.get(contextId) ?? "").trim();
  }

  private commitInterruptedHistory(contextId: string): void {
    const spoken = this.computeSpokenPrefix(contextId);
    const aid = this.assistantIuIdFor(contextId);
    const ms = this.playedOutMsByContext.get(contextId);
    const prefix = { chars: spoken.length, ms };
    const assistantIu = this.iuLedger.get(aid);
    if (!this.sessionOwnsSegmentation) {
      if (assistantIu?.state === "hypothesized") {
        this.iuLedger.commit(aid, prefix);
      } else if (assistantIu?.state === "committed") {
        assistantIu.committedPrefix = prefix;
      }
    }
    if (this.sessionOwnsSegmentation && this.transcriptViews) {
      this.persistHistory();
      this.clearTurnState(contextId);
      this.bus?.push(Route.Background, {
        kind: "metric.conversation",
        contextId,
        timestampMs: Date.now(),
        name: "llm.history_truncated_to_spoken",
        value: String(spoken.length),
      });
      return;
    }
    const existing = this.assistantMsgByContext.get(contextId);
    if (existing) {
      if (spoken) {
        existing.content = spoken;
      } else {
        const idx = this.history.indexOf(existing);
        if (idx >= 0) this.history.splice(idx, 1);
      }
    } else {
      const userText = this.turnUserText.get(contextId);
      if (userText !== undefined) {
        this.history.push({ role: "user", content: this.effectiveTurnUserText(contextId, userText) });
        if (spoken) this.history.push({ role: "assistant", content: spoken });
        this.maybeCompactHistory(contextId);
        this.trimHistory();
      }
    }
    this.bus?.push(Route.Background, {
      kind: "metric.conversation",
      contextId,
      timestampMs: Date.now(),
      name: "llm.history_truncated_to_spoken",
      value: String(spoken.length),
    });
    this.persistHistory();
    this.clearTurnState(contextId);
  }

  private trimHistory(): void {
    const maxMessages = this.maxHistoryTurns * 2;
    if (this.history.length > maxMessages) {
      this.history = this.history.slice(this.history.length - maxMessages);
    }
    this.pruneAgedOutTracking();
  }

  private pruneAgedOutTracking(): void {
    for (const [ctx, msg] of this.assistantMsgByContext) {
      if (!this.history.includes(msg)) this.clearTurnState(ctx);
    }
    for (const message of this.transientContextMessages) {
      if (!this.history.includes(message)) this.transientContextMessages.delete(message);
    }
  }

  private maybeCompactHistory(contextId: string): void {
    const cfg = this.opts.historyCompaction;
    if (!cfg || this.compactionInFlight) return;
    const highWaterTokens = cfg.highWaterTokens ?? 4_000;
    if (estimateHistoryTokens(this.history) < highWaterTokens) return;
    const retainMessages = cfg.retainMessages ?? 8;
    const target = this.history;
    const beforeLength = target.length;
    const boundary = safeCompactionBoundary(target, Math.max(0, target.length - retainMessages));
    if (boundary <= 0) return;
    const toSummarize = target.slice(0, boundary);
    this.compactionInFlight = true;
    this.bus?.push(Route.Background, {
      kind: "history_compaction",
      contextId,
      timestampMs: Date.now(),
      phase: "started",
      beforeMessages: beforeLength,
    });
    void this.runCompaction(cfg.compactor, target, toSummarize, boundary, beforeLength, contextId);
  }

  private async runCompaction(
    compactor: HistoryCompactor,
    target: HistoryMessage[],
    toSummarize: readonly HistoryMessage[],
    boundary: number,
    beforeLength: number,
    contextId: string,
  ): Promise<void> {
    try {
      let afterMessages: number | undefined;
      try {
        const summary = await compactor.compact(toSummarize);
        if (this.history === target) {
          target.splice(0, boundary, ...summary.map((message) => ({ ...message })));
          this.pruneAgedOutTracking();
          this.persistHistory();
          afterMessages = this.history.length;
        }
      } catch (err) {
        this.bus?.push(Route.Background, {
          kind: "llm.error",
          contextId,
          timestampMs: Date.now(),
          component: "bridge" as const,
          category: categorizeLlmError(err),
          cause: err instanceof Error ? err : new Error(String(err)),
          isRecoverable: true,
        });
      }
      this.bus?.push(Route.Background, {
        kind: "history_compaction",
        contextId,
        timestampMs: Date.now(),
        phase: "committed",
        beforeMessages: beforeLength,
        ...(afterMessages !== undefined ? { afterMessages } : {}),
      });
    } finally {
      this.compactionInFlight = false;
    }
  }

  private clearTurnState(contextId: string): void {
    const aid = this.assistantIuIdFor(contextId);
    if (!this.sessionOwnsSegmentation && this.iuLedger.get(aid)?.state === "hypothesized") {
      this.iuLedger.revoke(aid);
    }
    this.spokenByContext.delete(contextId);
    this.turnUserText.delete(contextId);
    this.turnUserCommittedByContext.delete(contextId);
    this.turnUserLiveByContext.delete(contextId);
    this.assistantMsgByContext.delete(contextId);
    this.wordTimestampsByContext.delete(contextId);
    this.playedOutMsByContext.delete(contextId);
  }

  private effectiveTurnUserText(contextId: string, fallback: string): string {
    const committed = this.turnUserCommittedByContext.get(contextId) ?? "";
    const live = this.turnUserLiveByContext.get(contextId) ?? "";
    const accumulated = [committed, live].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    return accumulated || fallback.trim();
  }

  private appendTurnUserCommitted(contextId: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const committed = this.turnUserCommittedByContext.get(contextId) ?? "";
    if (committed === trimmed || committed.endsWith(` ${trimmed}`) || committed.endsWith(trimmed)) return;
    this.turnUserCommittedByContext.set(contextId, committed ? `${committed} ${trimmed}` : trimmed);
  }
}


async function withPrewarmTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`reasoner prewarm timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function* withStreamIdleTimeout<T>(
  source: AsyncIterable<T>,
  timeoutMs: number,
  signal: AbortSignal,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  for (;;) {
    const next = await nextWithTimeout(iterator, timeoutMs, signal);
    if (next.done === true) return;
    yield next.value;
  }
}

async function nextWithTimeout<T>(
  iterator: AsyncIterator<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<IteratorResult<T>> {
  return await new Promise<IteratorResult<T>>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("AI SDK stream aborted"));
      return;
    }
    const timeout = setTimeout(() => {
      void iterator.return?.(undefined);
      reject(new Error(`AI SDK stream idle timeout after ${String(timeoutMs)}ms`));
    }, timeoutMs);
    const onAbort = (): void => {
      clearTimeout(timeout);
      void iterator.return?.(undefined);
      reject(new Error("AI SDK stream aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (next) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onAbort);
        resolve(next);
      },
      (err: unknown) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
