import type { VoicePacket, PacketByKind } from "./packets.js";
import { ErrorCategory, type ConversationMetricPacket, type PipelineErrorPacket } from "./packets.js";
import { RingBuffer } from "./ring-buffer.js";

declare const process: { readonly env: Readonly<Record<string, string | undefined>> } | undefined;

function devChecksEnabled(): boolean {
  return typeof process !== "undefined" && process.env.NODE_ENV !== "production";
}

export enum Route {
  Critical = 0,
  Media = 1,
  Main = 2,
  Background = 3,
}

export const SLOW_HANDLER_WARN_MS = 100;

export const MEDIA_KINDS: ReadonlySet<string> = new Set([
  "user.audio_received",
  "denoise.audio",
  "vad.audio",
  "stt.audio",
  "eos.audio",
  "tts.audio",
  "record.user_audio",
  "record.assistant_audio",
]);

const MEDIA_ORDERED_KINDS: ReadonlySet<string> = new Set(["stt.finalize"]);

const INTERCEPTED_KINDS: ReadonlySet<string> = new Set([...MEDIA_KINDS, "tts.end"]);

export type PacketHandler<
  T extends VoicePacket = VoicePacket,
  R extends void | Promise<void> = void | Promise<void>,
> = (pkt: T) => R;

export type SyncHandlerResult =
  | void
  | undefined
  | null
  | string
  | number
  | boolean
  | bigint
  | symbol
  | (object & { then?: never });

export type DispatchMode =
  | { concurrent: true; serial?: never }
  | { serial: true; concurrent?: never };

export interface PipelineBus {
  push<T extends readonly VoicePacket[]>(route: Route, ...packets: T): void;

  on<K extends string>(kind: K, handler: (pkt: PacketByKind<K>) => SyncHandlerResult): () => void;
  on<K extends string>(kind: K, handler: (pkt: PacketByKind<K>) => unknown, mode: DispatchMode): () => void;
  on<T extends VoicePacket>(kind: T["kind"], handler: (pkt: T) => SyncHandlerResult): () => void;
  on<T extends VoicePacket>(kind: T["kind"], handler: (pkt: T) => unknown, mode: DispatchMode): () => void;

  start(): Promise<void>;

  stop(): void;

  readonly allPackets: ReadableStream<{ route: Route; packet: VoicePacket }>;
}

export interface PipelineBusConfig {
  mediaCapacity?: number;
  mainCapacity?: number;
  bgCapacity?: number;
  onBackgroundDrop?: (dropped: VoicePacket) => void;
  onMediaDrop?: (dropped: VoicePacket) => void;
  onMainDrop?: (dropped: VoicePacket) => void;
  onQueueDelay?: (kind: string, delayMs: number) => void;
  onPacket?: (route: Route, packet: VoicePacket) => void;
  interceptMedia?: (packet: VoicePacket) => VoicePacket | null;
}

export class PipelineBusImpl implements PipelineBus {
  private readonly critical = new RingBuffer<VoicePacket>(Infinity);
  private readonly media: RingBuffer<VoicePacket>;
  private readonly main: RingBuffer<VoicePacket>;
  private readonly background: RingBuffer<VoicePacket>;
  private handlers = new Map<string, Set<PacketHandler>>();
  private readonly serialQueues = new Map<PacketHandler, SerialQueue>();
  private running = false;
  private flushingMedia = false;
  private sttAudioDepth = 0;
  private restResolver: (() => void) | null = null;
  private warnedMainMediaKinds = new Set<string>();
  private warnedSlowKinds = new Set<string>();
  private readonly timeHandlers = devChecksEnabled();
  private allPacketsController:
    | ReadableStreamDefaultController<{ route: Route; packet: VoicePacket }>
    | null = null;

  readonly allPackets: ReadableStream<{ route: Route; packet: VoicePacket }>;

  private readonly onMediaDrop: ((dropped: VoicePacket) => void) | undefined;
  private readonly onMainDrop: ((dropped: VoicePacket) => void) | undefined;
  private mainOverflowLogged = false;
  private readonly onBgDrop: ((dropped: VoicePacket) => void) | undefined;
  private readonly onQueueDelay: ((kind: string, delayMs: number) => void) | undefined;
  private readonly enqueuedAt = new WeakMap<VoicePacket, number>();
  private readonly onPacket: ((route: Route, packet: VoicePacket) => void) | undefined;
  private readonly interceptMedia: ((packet: VoicePacket) => VoicePacket | null) | undefined;

  constructor(config?: PipelineBusConfig) {
    const mediaCapacity = config?.mediaCapacity ?? 8192;
    const mainCapacity = config?.mainCapacity ?? 4096;
    const bgCapacity = config?.bgCapacity ?? 2048;
    if (mediaCapacity < 1) throw new Error("mediaCapacity must be >= 1");
    if (mainCapacity < 1) throw new Error("mainCapacity must be >= 1");
    if (bgCapacity < 1) throw new Error("bgCapacity must be >= 1");
    this.media = new RingBuffer<VoicePacket>(mediaCapacity);
    this.main = new RingBuffer<VoicePacket>(mainCapacity);
    this.background = new RingBuffer<VoicePacket>(bgCapacity);
    this.onMediaDrop = config?.onMediaDrop;
    this.onMainDrop = config?.onMainDrop;
    this.onBgDrop = config?.onBackgroundDrop;
    this.onQueueDelay = config?.onQueueDelay;
    this.onPacket = config?.onPacket;
    this.interceptMedia = config?.interceptMedia;
    this.allPackets = new ReadableStream<{ route: Route; packet: VoicePacket }>({
      start: (controller) => {
        this.allPacketsController = controller;
      },
      cancel: () => {
        this.allPacketsController = null;
      },
    });
  }

  push<T extends readonly VoicePacket[]>(route: Route, ...packets: T): void {
    for (const p of packets) {
      if (route === Route.Main && MEDIA_KINDS.has(p.kind)) {
        this.warnMediaOnMainOnce(p.kind);
      }
      this.publishAllPackets(route, p);
      const isMediaOrdered = MEDIA_ORDERED_KINDS.has(p.kind);
      const lane = isMediaOrdered ? Route.Media : route;
      if (lane === Route.Media && this.running && !(isMediaOrdered && this.hasUnfinishedMedia())) {
        this.dispatchMedia(p);
        continue;
      }
      if (this.onQueueDelay) this.enqueuedAt.set(p, Date.now());
      this.enqueue(lane, p);
    }
  }

  on<K extends string>(kind: K, handler: (pkt: PacketByKind<K>) => SyncHandlerResult): () => void;
  on<K extends string>(kind: K, handler: (pkt: PacketByKind<K>) => unknown, mode: DispatchMode): () => void;
  on<T extends VoicePacket>(kind: T["kind"], handler: (pkt: T) => SyncHandlerResult): () => void;
  on<T extends VoicePacket>(kind: T["kind"], handler: (pkt: T) => unknown, mode: DispatchMode): () => void;
  on(kind: string, handler: (pkt: never) => unknown, mode?: DispatchMode): () => void {
    let set = this.handlers.get(kind);
    if (!set) {
      set = new Set();
      this.handlers.set(kind, set);
    }
    const h = handler as unknown as PacketHandler;
    set.add(h);
    if (mode?.serial && !this.serialQueues.has(h)) this.serialQueues.set(h, this.serialQueue(h));
    return () => {
      set!.delete(h);
      if (![...this.handlers.values()].some((others) => others.has(h))) this.serialQueues.delete(h);
      if (set!.size === 0) {
        this.handlers.delete(kind);
      }
    };
  }

  subscriberCount(kind: string): number {
    return this.handlers.get(kind)?.size ?? 0;
  }

  hasSubscribers(kind: string): boolean {
    return this.subscriberCount(kind) > 0;
  }

  async start(): Promise<void> {
    this.running = true;
    this.flushMedia();
    await this.drainRest();
  }

  stop(): void {
    this.running = false;
    this.drainOnStop(this.critical);
    this.flushMedia();
    this.drainOnStop(this.main);
    this.background.clear();
    this.wakeDrainLoop();
  }

  private queueFor(r: Route): RingBuffer<VoicePacket> {
    if (r === Route.Critical) return this.critical;
    if (r === Route.Media) return this.media;
    if (r === Route.Main) return this.main;
    return this.background;
  }

  private enqueue(lane: Route, packet: VoicePacket): void {
    const queue = this.queueFor(lane);
    if (lane === Route.Main && queue.length < queue.capacity) {
      this.mainOverflowLogged = false;
    }
    const evicted = queue.push(packet);
    if (evicted) this.handleOverflow(lane, evicted);
    if (lane !== Route.Media) this.wakeDrainLoop();
  }

  private handleOverflow(lane: Route, evicted: VoicePacket): void {
    if (MEDIA_ORDERED_KINDS.has(evicted.kind)) {
      this.enqueue(Route.Critical, evicted);
      return;
    }
    if (lane === Route.Media) {
      this.onMediaDrop?.(evicted);
      this.enqueueDropMetric("pipeline.bus.media.dropped", evicted);
      return;
    }
    if (lane === Route.Main) {
      if (!this.mainOverflowLogged) {
        this.mainOverflowLogged = true;
        console.error(
          `PipelineBus: Main queue full (${this.main.capacity}) — dropping oldest packets, ` +
            `first was "${evicted.kind}" (contextId=${evicted.contextId}). ` +
            `Session turn may be broken. Further drops in this episode are counted, not logged.`,
        );
      }
      this.onMainDrop?.(evicted);
      this.enqueueDropMetric("pipeline.bus.main.dropped", evicted);
      return;
    }
    this.onBgDrop?.(evicted);
    this.enqueueDropMetric("pipeline.bus.background.dropped", evicted);
  }

  private wakeDrainLoop(): void {
    this.restResolver?.();
    this.restResolver = null;
  }

  private warnSlowHandlerOnce(kind: string): void {
    if (this.warnedSlowKinds.has(kind)) return;
    this.warnedSlowKinds.add(kind);
    console.warn(
      `PipelineBus: the handlers for "${kind}" held the thread for >=${String(SLOW_HANDLER_WARN_MS)}ms. ` +
        `Nothing else in the call can run in that time, audio included. Move the computation off this thread.`,
    );
  }

  private warnMediaOnMainOnce(kind: string): void {
    if (this.warnedMainMediaKinds.has(kind)) return;
    this.warnedMainMediaKinds.add(kind);
    if (devChecksEnabled()) {
      console.warn(
        `PipelineBus: media kind "${kind}" pushed onto Route.Main — use Route.Media instead.`,
      );
    }
  }

  private hasUnfinishedMedia(): boolean {
    return this.media.length > 0 || this.sttAudioDepth > 0;
  }

  private flushMedia(): void {
    if (this.flushingMedia) return;
    this.flushingMedia = true;
    try {
      for (let packet = this.media.shift(); packet; packet = this.media.shift()) {
        this.reportQueueDelay(packet);
        this.dispatchMedia(packet);
      }
    } finally {
      this.flushingMedia = false;
    }
  }

  private async drainRest(): Promise<void> {
    while (this.running) {
      const packet = this.critical.shift() ?? this.main.shift() ?? this.background.shift();
      if (!packet) {
        await new Promise<void>((resolve) => {
          this.restResolver = resolve;
        });
        continue;
      }
      this.dispatch(packet);
      await Promise.resolve();
    }
  }

  private publishAllPackets(route: Route, packet: VoicePacket): void {
    this.onPacket?.(route, packet);
    if (!this.allPacketsController) return;
    if (!this.allPackets.locked) return;
    try {
      this.allPacketsController.enqueue({ route, packet });
    } catch {
      this.allPacketsController = null;
    }
  }

  private enqueueDropMetric(name: string, dropped: VoicePacket): void {
    const metric: ConversationMetricPacket = {
      kind: "metric.conversation",
      contextId: dropped.contextId,
      timestampMs: Date.now(),
      name,
      value: dropped.kind,
    };
    this.publishAllPackets(Route.Background, metric);
    this.background.push(metric);
    this.wakeDrainLoop();
  }

  private reportQueueDelay(pkt: VoicePacket): void {
    if (!this.onQueueDelay) return;
    const at = this.enqueuedAt.get(pkt);
    if (at === undefined) return;
    this.enqueuedAt.delete(pkt);
    this.onQueueDelay(pkt.kind, Date.now() - at);
  }

  private intercept(pkt: VoicePacket): VoicePacket | null {
    if (!this.interceptMedia) return pkt;
    try {
      return this.interceptMedia(pkt);
    } catch (err) {
      this.emitHandlerError(pkt, err);
      return null;
    }
  }

  private dispatchMedia(incoming: VoicePacket): void {
    const pkt = this.intercept(incoming);
    if (!pkt) return;
    const matches = this.handlers.get(pkt.kind);
    if (!matches) return;
    const isSttAudio = pkt.kind === "stt.audio";
    if (isSttAudio) this.sttAudioDepth += 1;
    this.deliver(matches, pkt);
    if (!isSttAudio) return;
    this.sttAudioDepth -= 1;
    if (this.sttAudioDepth === 0 && this.media.length > 0) this.flushMedia();
  }

  private dispatch(incoming: VoicePacket): void {
    this.reportQueueDelay(incoming);
    const pkt = INTERCEPTED_KINDS.has(incoming.kind) ? this.intercept(incoming) : incoming;
    const matches = pkt && this.handlers.get(pkt.kind);
    if (matches) this.deliver(matches, pkt);
  }

  private deliver(handlers: ReadonlySet<PacketHandler>, pkt: VoicePacket): void {
    const startedAt = this.timeHandlers ? Date.now() : 0;
    for (const handler of handlers) {
      const queue = this.serialQueues.get(handler);
      if (queue) queue.accept(pkt);
      else void this.invoke(handler, pkt);
    }
    if (this.timeHandlers && Date.now() - startedAt >= SLOW_HANDLER_WARN_MS) this.warnSlowHandlerOnce(pkt.kind);
  }

  private invoke(handler: PacketHandler, pkt: VoicePacket): Promise<void> | undefined {
    try {
      const pending = handler(pkt);
      return pending ? this.reportRejection(pending, pkt) : undefined;
    } catch (err) {
      this.emitHandlerError(pkt, err);
      return undefined;
    }
  }

  private async reportRejection(pending: Promise<void>, pkt: VoicePacket): Promise<void> {
    try {
      await pending;
    } catch (err) {
      this.emitHandlerError(pkt, err);
    }
  }

  private serialQueue(handler: PacketHandler): SerialQueue {
    return new SerialQueue(
      this.main.capacity,
      (pkt) => (this.handlers.get(pkt.kind)?.has(handler) ? this.invoke(handler, pkt) : undefined),
      (dropped) => {
        this.enqueueDropMetric("pipeline.bus.listener.dropped", dropped);
      },
    );
  }

  private emitHandlerError(pkt: VoicePacket, err: unknown): void {
    const errorPkt: PipelineErrorPacket = {
      kind: "pipeline.error",
      contextId: pkt.contextId,
      timestampMs: Date.now(),
      component: "pipeline",
      category: ErrorCategory.InternalFault,
      cause: err instanceof Error ? err : new Error(String(err)),
      isRecoverable: true,
    };
    this.push(Route.Critical, errorPkt);
  }

  private drainOnStop(queue: RingBuffer<VoicePacket>): void {
    for (let packet = queue.shift(); packet; packet = queue.shift()) this.dispatch(packet);
  }
}

class SerialQueue {
  private readonly waiting: RingBuffer<VoicePacket>;
  private busy = false;

  constructor(
    capacity: number,
    private readonly run: (pkt: VoicePacket) => Promise<void> | undefined,
    private readonly onDrop: (dropped: VoicePacket) => void,
  ) {
    this.waiting = new RingBuffer(capacity);
  }

  accept(pkt: VoicePacket): void {
    if (!this.busy) {
      this.work(pkt);
      return;
    }
    const dropped = this.waiting.push(pkt);
    if (dropped) this.onDrop(dropped);
  }

  private work(first: VoicePacket): void {
    for (let pkt: VoicePacket | undefined = first; pkt; pkt = this.waiting.shift()) {
      const pending = this.run(pkt);
      if (!pending) continue;
      this.busy = true;
      void pending.then(() => {
        this.busy = false;
        const next = this.waiting.shift();
        if (next) this.work(next);
      });
      return;
    }
  }
}
