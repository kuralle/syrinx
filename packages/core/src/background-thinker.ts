import { audioBytesPerSample } from "./audio-envelope.js";
import { categorizeLlmError } from "./error-handler.js";
import * as make from "./packet-factories.js";
import type { TextToSpeechAudioPacket } from "./packets.js";
import { Route, type PipelineBus } from "./pipeline-bus.js";
import type { Reasoner, ReasonerMessage, ReasonerUsage, ReasoningPart } from "./reasoner.js";
import { RingBuffer } from "./ring-buffer.js";
import { DeadlineTimer, TimerScheduler, type Scheduler } from "./scheduler.js";

export type BackgroundThinkerScheduling = "WHEN_IDLE" | "INTERRUPT";

export interface BackgroundThinkerOptions {
  readonly thinker: Reasoner;
  readonly scheduling?: BackgroundThinkerScheduling;
  readonly cancelOnBargeIn?: boolean;
  readonly onResult?: (result: BackgroundThinkerResult) => void;
  readonly scheduler?: Scheduler;
}

export interface BackgroundThinkerRequest {
  readonly taskId?: string;
  readonly contextId: string;
  readonly userText: string;
  readonly messages: readonly ReasonerMessage[];
  readonly toolArgs?: Record<string, unknown>;
  readonly scheduling?: BackgroundThinkerScheduling;
}

export interface BackgroundThinkerResult {
  readonly taskId: string;
  readonly contextId: string;
  readonly deliveryContextId: string;
  readonly text: string;
  readonly toolCalls: readonly Extract<ReasoningPart, { type: "tool-call" }>[];
  readonly toolResults: readonly Extract<ReasoningPart, { type: "tool-result" }>[];
  readonly stageTimings: readonly Extract<ReasoningPart, { type: "stage-timing" }>[];
  readonly usage?: ReasonerUsage;
}

interface Task {
  readonly taskId: string;
  readonly deliveryContextId: string;
  readonly request: BackgroundThinkerRequest;
  readonly scheduling: BackgroundThinkerScheduling;
  readonly controller: AbortController;
}

interface Delivery {
  readonly task: Task;
  readonly result: BackgroundThinkerResult;
}

interface Hold {
  readonly timer: DeadlineTimer;
  audioEndsAtMs?: number;
  reportsPlayout?: boolean;
  isSpoken?: boolean;
}

const USER_TURN = "user_turn";
const USER_TURN_LIMIT_MS = 60_000;
const ENDPOINTING_GRACE_MS = 2_000;
const TURN_ACCEPTANCE_GRACE_MS = 250;
const GENERATION_LIMIT_MS = 120_000;
const SPEECH_START_GRACE_MS = 8_000;
const SPEECH_GAP_GRACE_MS = 5_000;
const PLAYOUT_REPORT_GRACE_MS = 2_000;

export class BackgroundThinker {
  private readonly scheduler: Scheduler;
  private readonly tasks = new Map<string, Task>();
  private readonly deliveries = new RingBuffer<Delivery>(Infinity);
  private readonly holds = new Map<string, Hold>();
  private readonly interruptedContexts = new Set<string>();
  private readonly selfInterruptedContexts = new Set<string>();
  private readonly disposers: Array<() => void> = [];
  private bus: PipelineBus | null = null;
  private disposed = false;
  private taskCounter = 0;

  constructor(private readonly opts: BackgroundThinkerOptions) {
    this.scheduler = opts.scheduler ?? new TimerScheduler();
  }

  attach(bus: PipelineBus): void {
    if (this.disposed) throw new Error("BackgroundThinker: cannot attach after dispose()");
    if (this.bus) throw new Error("BackgroundThinker: already attached to a bus");
    this.bus = bus;
    this.disposers.push(
      bus.on("vad.speech_started", () => this.hold(USER_TURN, USER_TURN_LIMIT_MS)),
      bus.on("vad.speech_ended", () => this.hold(USER_TURN, ENDPOINTING_GRACE_MS)),
      bus.on("eos.turn_complete", () => this.hold(USER_TURN, TURN_ACCEPTANCE_GRACE_MS)),
      bus.on("user.input", ({ contextId }) => {
        this.interruptedContexts.delete(contextId);
        this.dropSupersededGenerations();
        this.hold(speechOf(contextId), GENERATION_LIMIT_MS);
        this.release(USER_TURN);
      }),
      bus.on("llm.done", ({ contextId, text }) => {
        if (!text.trim()) this.release(speechOf(contextId));
        else this.awaitSpeech(contextId);
      }),
      bus.on("tts.audio", (pkt) => this.noteAudio(pkt)),
      bus.on("tts.end", ({ contextId }) => this.noteSpeechEnd(contextId)),
      bus.on("tts.playout_progress", ({ contextId, complete }) => {
        const hold = this.holds.get(speechOf(contextId));
        if (!hold) return;
        hold.reportsPlayout = true;
        if (complete && hold.isSpoken) this.release(speechOf(contextId));
      }),
      bus.on("llm.error", ({ contextId, component }) => {
        if (component !== "iu_ledger") this.releaseUnlessAudible(contextId);
      }),
      bus.on("tts.error", ({ contextId }) => this.releaseUnlessAudible(contextId)),
      bus.on("reasoning.suspended", ({ contextId }) => this.awaitSpeech(contextId)),
      bus.on("interrupt.tts", ({ contextId }) => this.noteInterruption(contextId)),
    );
  }

  submit(request: BackgroundThinkerRequest): string {
    if (!this.bus) throw new Error("BackgroundThinker: attach(bus) before submit()");
    const taskId = request.taskId ?? this.nextTaskId();
    if (this.tasks.has(taskId)) throw new Error(`BackgroundThinker: task "${taskId}" is already running`);
    const task: Task = {
      taskId,
      deliveryContextId: `${request.contextId}:${taskId}`,
      request,
      scheduling: request.scheduling ?? this.opts.scheduling ?? "WHEN_IDLE",
      controller: new AbortController(),
    };
    this.tasks.set(taskId, task);
    void this.run(task);
    return taskId;
  }

  cancel(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    this.tasks.delete(taskId);
    task.controller.abort();
    return true;
  }

  cancelAll(): void {
    for (const taskId of [...this.tasks.keys()]) this.cancel(taskId);
    this.deliveries.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAll();
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const { timer } of this.holds.values()) timer.clear();
    this.holds.clear();
    this.interruptedContexts.clear();
    this.selfInterruptedContexts.clear();
    this.bus = null;
  }

  private nextTaskId(): string {
    let taskId: string;
    do {
      this.taskCounter += 1;
      taskId = `thinker-${String(this.taskCounter)}`;
    } while (this.tasks.has(taskId));
    return taskId;
  }

  private async run(task: Task): Promise<void> {
    try {
      const result = await this.think(task);
      if (!this.isCurrent(task)) return;
      if (!result.text.trim()) throw new Error("Background thinker finished without an answer");
      this.schedule({ task, result });
    } catch (err) {
      if (this.isCurrent(task)) this.fail(task, err);
    }
  }

  private async think(task: Task): Promise<BackgroundThinkerResult> {
    const { request, controller, taskId, deliveryContextId } = task;
    const toolCalls: Extract<ReasoningPart, { type: "tool-call" }>[] = [];
    const toolResults: Extract<ReasoningPart, { type: "tool-result" }>[] = [];
    const stageTimings: Extract<ReasoningPart, { type: "stage-timing" }>[] = [];
    let text = "";
    let usage: ReasonerUsage | undefined;
    let finished = false;

    for await (const part of this.opts.thinker.stream({
      userText: request.userText,
      messages: request.messages,
      ...(request.toolArgs ? { toolArgs: request.toolArgs } : {}),
      signal: controller.signal,
    })) {
      if (controller.signal.aborted) break;
      if (part.type === "text-delta") text += part.text;
      else if (part.type === "tool-call") toolCalls.push(part);
      else if (part.type === "tool-result") toolResults.push(part);
      else if (part.type === "stage-timing") stageTimings.push(part);
      else if (part.type === "error") throw part.cause;
      else if (part.type === "suspended") throw new Error("Background thinker suspended; run approvals in the foreground");
      else if (part.type === "blocked") {
        text = part.userFacingMessage;
        finished = true;
        break;
      } else if (part.type === "finish") {
        if (part.reason === "tool") throw new Error("Background thinker stopped before answering its tool call");
        text = part.text || text;
        usage = part.usage;
        finished = true;
        break;
      }
    }
    if (!finished && !controller.signal.aborted) throw new Error("Background thinker ended before finishing its answer");

    return {
      taskId,
      contextId: request.contextId,
      deliveryContextId,
      text,
      toolCalls,
      toolResults,
      stageTimings,
      ...(usage ? { usage } : {}),
    };
  }

  private isCurrent(task: Task): boolean {
    return this.tasks.get(task.taskId) === task;
  }

  private schedule(delivery: Delivery): void {
    const { task, result } = delivery;
    if (result.usage) {
      this.bus?.push(Route.Background, {
        kind: "usage.recorded",
        contextId: task.deliveryContextId,
        timestampMs: Date.now(),
        stage: "llm",
        ...result.usage,
      });
    }
    if (task.scheduling === "INTERRUPT") {
      this.interruptSpeech();
      this.deliver(delivery);
      return;
    }
    this.deliveries.push(delivery);
    this.drain();
  }

  private drain(): void {
    while (this.holds.size === 0) {
      const delivery = this.deliveries.shift();
      if (!delivery) return;
      if (this.isCurrent(delivery.task)) this.deliver(delivery);
    }
  }

  private deliver({ task, result }: Delivery): void {
    this.tasks.delete(task.taskId);
    this.interruptedContexts.delete(task.deliveryContextId);
    this.hold(speechOf(task.deliveryContextId), SPEECH_START_GRACE_MS);
    this.bus?.push(Route.Main, make.injectMessage(task.deliveryContextId, Date.now(), result.text));
    this.opts.onResult?.(result);
  }

  private fail(task: Task, err: unknown): void {
    this.tasks.delete(task.taskId);
    const cause = err instanceof Error ? err : new Error(String(err));
    this.bus?.push(Route.Critical, {
      kind: "llm.error",
      contextId: task.deliveryContextId,
      timestampMs: Date.now(),
      component: "bridge" as const,
      category: categorizeLlmError(cause),
      cause,
      isRecoverable: true,
    });
  }

  private interruptSpeech(): void {
    for (const key of [...this.holds.keys()]) {
      if (key === USER_TURN) continue;
      const contextId = contextOf(key);
      this.selfInterruptedContexts.add(contextId);
      this.dropHold(key);
      this.bus?.push(Route.Critical, make.interruptDetected(contextId, Date.now(), "thinker"));
    }
  }

  private noteInterruption(contextId: string): void {
    this.interruptedContexts.add(contextId);
    const causedByDelivery = this.selfInterruptedContexts.delete(contextId);
    if (this.opts.cancelOnBargeIn && !causedByDelivery) this.cancelAll();
    this.release(speechOf(contextId));
  }

  private noteAudio(pkt: TextToSpeechAudioPacket): void {
    if (this.interruptedContexts.has(pkt.contextId)) return;
    const nowMs = Date.now();
    const samples = pkt.audio.byteLength / audioBytesPerSample(pkt.encoding ?? "pcm_s16le");
    const hold = this.holdFor(speechOf(pkt.contextId));
    hold.isSpoken = false;
    hold.audioEndsAtMs = Math.max(nowMs, hold.audioEndsAtMs ?? nowMs) + (samples / pkt.sampleRateHz) * 1000;
    hold.timer.arm(hold.audioEndsAtMs - nowMs + SPEECH_GAP_GRACE_MS);
  }

  private noteSpeechEnd(contextId: string): void {
    const key = speechOf(contextId);
    const hold = this.holds.get(key);
    if (!hold) return;
    hold.isSpoken = true;
    const remainingMs = Math.max(0, (hold.audioEndsAtMs ?? 0) - Date.now());
    if (hold.reportsPlayout) hold.timer.arm(remainingMs + PLAYOUT_REPORT_GRACE_MS);
    else if (remainingMs > 0) hold.timer.arm(remainingMs);
    else this.release(key);
  }

  private awaitSpeech(contextId: string): void {
    const key = speechOf(contextId);
    if (this.interruptedContexts.has(contextId)) return;
    if (this.holds.get(key)?.audioEndsAtMs === undefined) this.hold(key, SPEECH_START_GRACE_MS);
  }

  private releaseUnlessAudible(contextId: string): void {
    const key = speechOf(contextId);
    if (this.holds.get(key)?.audioEndsAtMs === undefined) this.release(key);
  }

  private hold(key: string, limitMs: number): void {
    this.holdFor(key).timer.arm(limitMs);
  }

  private holdFor(key: string): Hold {
    let hold = this.holds.get(key);
    if (!hold) {
      const timerKey = `voice.background_thinker.hold:${key}`;
      hold = { timer: new DeadlineTimer(this.scheduler, timerKey, Date.now, () => this.release(key)) };
      this.holds.set(key, hold);
    }
    return hold;
  }

  private release(key: string): void {
    if (this.dropHold(key)) this.drain();
  }

  private dropHold(key: string): boolean {
    this.holds.get(key)?.timer.clear();
    return this.holds.delete(key);
  }

  private dropSupersededGenerations(): void {
    for (const [key, hold] of [...this.holds]) {
      if (key !== USER_TURN && hold.audioEndsAtMs === undefined) this.dropHold(key);
    }
  }
}

const SPEECH_PREFIX = "speech:";

function speechOf(contextId: string): string {
  return `${SPEECH_PREFIX}${contextId}`;
}

function contextOf(key: string): string {
  return key.slice(SPEECH_PREFIX.length);
}
