import type { VoicePacket, AsyncPacket, PacketByKind } from "./packets.js";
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
  criticalBatchSize?: number;
  onBackgroundDrop?: (dropped: VoicePacket) => void;
  onMediaDrop?: (dropped: VoicePacket) => void;
  onMainDrop?: (dropped: VoicePacket) => void;
  onQueueDelay?: (kind: string, delayMs: number) => void;
  onPacket?: (route: Route, packet: VoicePacket) => void;
}

export class PipelineBusImpl implements PipelineBus {
  private readonly critical = new RingBuffer<VoicePacket>(Infinity);
  private readonly media: RingBuffer<VoicePacket>;
  private readonly main: RingBuffer<VoicePacket>;
  private readonly background: RingBuffer<VoicePacket>;
  private handlers = new Map<string, Set<PacketHandler>>();
  private concurrentHandlers = new Set<PacketHandler>();
  private running = false;
  private mediaResolver: (() => void) | null = null;
  private restResolver: (() => void) | null = null;
  private warnedMainMediaKinds = new Set<string>();
  private warnedSlowKinds = new Set<string>();
  private readonly timeHandlers = devChecksEnabled();
  private allPacketsController:
    | ReadableStreamDefaultController<{ route: Route; packet: VoicePacket }>
    | null = null;

  readonly allPackets: ReadableStream<{ route: Route; packet: VoicePacket }>;

  private readonly criticalBatchSize: number;
  private readonly onMediaDrop: ((dropped: VoicePacket) => void) | undefined;
  private readonly onMainDrop: ((dropped: VoicePacket) => void) | undefined;
  private mainOverflowLogged = false;
  private readonly onBgDrop: ((dropped: VoicePacket) => void) | undefined;
  private readonly onQueueDelay: ((kind: string, delayMs: number) => void) | undefined;
  private readonly enqueuedAt = new WeakMap<VoicePacket, number>();
  private readonly onPacket: ((route: Route, packet: VoicePacket) => void) | undefined;

  constructor(config?: PipelineBusConfig) {
    const mediaCapacity = config?.mediaCapacity ?? 8192;
    const mainCapacity = config?.mainCapacity ?? 4096;
    const bgCapacity = config?.bgCapacity ?? 2048;
    this.criticalBatchSize = config?.criticalBatchSize ?? 4;
    if (mediaCapacity < 1) throw new Error("mediaCapacity must be >= 1");
    if (mainCapacity < 1) throw new Error("mainCapacity must be >= 1");
    if (bgCapacity < 1) throw new Error("bgCapacity must be >= 1");
    if (this.criticalBatchSize < 1) throw new Error("criticalBatchSize must be >= 1");
    this.media = new RingBuffer<VoicePacket>(mediaCapacity);
    this.main = new RingBuffer<VoicePacket>(mainCapacity);
    this.background = new RingBuffer<VoicePacket>(bgCapacity);
    this.onMediaDrop = config?.onMediaDrop;
    this.onMainDrop = config?.onMainDrop;
    this.onBgDrop = config?.onBackgroundDrop;
    this.onQueueDelay = config?.onQueueDelay;
    this.onPacket = config?.onPacket;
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
      if (this.onQueueDelay) this.enqueuedAt.set(p, Date.now());
      this.enqueue(MEDIA_ORDERED_KINDS.has(p.kind) ? Route.Media : route, p);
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
    if (mode?.concurrent) this.concurrentHandlers.add(h);
    return () => {
      set!.delete(h);
      this.concurrentHandlers.delete(h);
      if (set!.size === 0) {
        this.handlers.delete(kind);
      }
    };
  }

  hasSubscribers(kind: string): boolean {
    const set = this.handlers.get(kind);
    return set !== undefined && set.size > 0;
  }

  async start(): Promise<void> {
    this.running = true;
    await Promise.all([this.drainMedia(), this.drainRest()]);
  }

  stop(): void {
    this.running = false;
    this.drainOnStop(this.critical);
    this.drainOnStop(this.media);
    this.drainOnStop(this.main);
    this.background.clear();
    this.wakeDrainLoop(Route.Critical);
    this.wakeDrainLoop(Route.Media);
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
    this.wakeDrainLoop(lane);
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

  private wakeDrainLoop(route: Route): void {
    if (route === Route.Media) {
      this.mediaResolver?.();
      this.mediaResolver = null;
      return;
    }
    this.restResolver?.();
    this.restResolver = null;
  }

  private warnSlowHandlerOnce(kind: string): void {
    if (this.warnedSlowKinds.has(kind)) return;
    this.warnedSlowKinds.add(kind);
    console.warn(
      `PipelineBus: a non-concurrent handler for "${kind}" blocked the drain loop for ` +
        `>=${String(SLOW_HANDLER_WARN_MS)}ms. On Workers/DO this stops inbound provider ` +
        `events — audio stops being produced for that whole time, and the media lane ` +
        `cannot compensate. Return immediately and chain the work (see the OpenAI TTS ` +
        `plugin's synthQueue), or register the handler with { concurrent: true } if ` +
        `ordering does not matter.`,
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

  private async drainMedia(): Promise<void> {
    while (this.running) {
      const packet = this.media.shift();
      if (!packet) {
        await new Promise<void>((resolve) => {
          this.mediaResolver = resolve;
        });
        continue;
      }
      await this.dispatch(packet);
    }
  }

  private async drainRest(): Promise<void> {
    while (this.running) {
      const batch = this.dequeueBatch();
      if (batch.length === 0) {
        await new Promise<void>((resolve) => {
          this.restResolver = resolve;
        });
        continue;
      }
      for (const packet of batch) {
        await this.dispatch(packet);
      }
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
    this.wakeDrainLoop(Route.Background);
  }

  private dequeueBatch(): VoicePacket[] {
    const source = this.critical.length > 0 ? this.critical : this.main.length > 0 ? this.main : this.background;
    const limit = source === this.critical ? this.criticalBatchSize : 1;
    const batch: VoicePacket[] = [];
    while (batch.length < limit) {
      const packet = source.shift();
      if (!packet) break;
      batch.push(packet);
    }
    return batch;
  }

  private async dispatch(pkt: VoicePacket): Promise<void> {
    if (this.onQueueDelay) {
      const at = this.enqueuedAt.get(pkt);
      if (at !== undefined) {
        this.enqueuedAt.delete(pkt);
        this.onQueueDelay(pkt.kind, Date.now() - at);
      }
    }
    const matches = this.handlers.get(pkt.kind);
    if (!matches || matches.size === 0) return;

    if ("isAsync" in pkt && (pkt as unknown as AsyncPacket).isAsync) {
      for (const h of matches) {
        void invokeDiscardingFailure(h, pkt);
      }
      return;
    }

    for (const h of matches) {
      const handler = h as PacketHandler;
      if (this.concurrentHandlers.has(handler)) {
        void (async () => {
          try {
            await handler(pkt);
          } catch (err) {
            this.emitHandlerError(pkt, err);
          }
        })();
        continue;
      }
      try {
        if (this.timeHandlers) {
          const startedAt = Date.now();
          await handler(pkt);
          if (Date.now() - startedAt >= SLOW_HANDLER_WARN_MS) this.warnSlowHandlerOnce(pkt.kind);
        } else {
          await handler(pkt);
        }
      } catch (err) {
        this.emitHandlerError(pkt, err);
      }
    }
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
    for (let packet = queue.shift(); packet; packet = queue.shift()) {
      void this.dispatchDiscardingFailure(packet);
    }
  }

  private async dispatchDiscardingFailure(pkt: VoicePacket): Promise<void> {
    try {
      await this.dispatch(pkt);
    } catch {
      return;
    }
  }
}

async function invokeDiscardingFailure(handler: PacketHandler, pkt: VoicePacket): Promise<void> {
  try {
    await handler(pkt);
  } catch {
    return;
  }
}
