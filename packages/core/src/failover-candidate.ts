import { ProviderCircuitBreaker, type CircuitBreakerKey } from "./circuit-breaker.js";
import * as make from "./packet-factories.js";
import { ErrorCategory, type PacketByKind, type PipelineErrorPacket, type VoiceErrorPacket, type VoicePacket } from "./packets.js";
import { Route, type DispatchMode, type PipelineBus } from "./pipeline-bus.js";
import type { PluginConfig, VoicePlugin } from "./plugin-contract.js";

const ACCOUNTING_KINDS: ReadonlySet<string> = new Set(["usage.recorded", "metric.conversation"]);

export interface FailoverCandidate extends CircuitBreakerKey {
  readonly id: string;
  readonly createPlugin: () => VoicePlugin;
  readonly config?: PluginConfig;
}

export interface FailoverPoolOptions {
  readonly candidates: readonly FailoverCandidate[];
  readonly breaker?: ProviderCircuitBreaker;
}

interface CapturedHandler {
  readonly run: (packet: VoicePacket) => unknown;
  readonly serial: boolean;
}

export class CandidateBus implements PipelineBus {
  private readonly captured = new Map<string, Set<CapturedHandler>>();
  private readonly subscriptions = new Set<() => void>();
  private isRetired = false;

  constructor(
    private readonly parent: PipelineBus,
    private readonly capturedKinds: ReadonlySet<string>,
    private readonly onOutput: (route: Route, packet: VoicePacket) => void,
  ) {}

  get allPackets(): PipelineBus["allPackets"] {
    return this.parent.allPackets;
  }

  get retired(): boolean {
    return this.isRetired;
  }

  push<T extends readonly VoicePacket[]>(route: Route, ...packets: T): void {
    for (const packet of packets) {
      if (!this.isRetired) this.onOutput(route, packet);
      else if (ACCOUNTING_KINDS.has(packet.kind)) this.parent.push(route, packet);
    }
  }

  on<K extends string>(kind: K, handler: (pkt: PacketByKind<K>) => unknown, mode?: DispatchMode): () => void;
  on<T extends VoicePacket>(kind: T["kind"], handler: (pkt: T) => unknown, mode?: DispatchMode): () => void;
  on(kind: string, handler: (pkt: never) => unknown, mode?: DispatchMode): () => void {
    const run = handler as (packet: VoicePacket) => unknown;
    const unsubscribe = this.capturedKinds.has(kind)
      ? this.capture(kind, { run, serial: mode?.serial === true })
      : this.parent.on(kind, run, mode as DispatchMode);
    this.subscriptions.add(unsubscribe);
    return () => {
      this.subscriptions.delete(unsubscribe);
      unsubscribe();
    };
  }

  deliver(packet: VoicePacket): Promise<void> | undefined {
    const serial: Promise<void>[] = [];
    for (const handler of this.captured.get(packet.kind) ?? []) {
      const pending = this.run(handler, packet);
      if (pending && handler.serial) serial.push(pending);
    }
    return serial.length === 0 ? undefined : Promise.all(serial).then(() => undefined);
  }

  retire(): void {
    this.isRetired = true;
    for (const unsubscribe of this.subscriptions) unsubscribe();
    this.subscriptions.clear();
    this.captured.clear();
  }

  async start(): Promise<void> {}

  stop(): void {}

  private capture(kind: string, handler: CapturedHandler): () => void {
    const handlers = this.captured.get(kind) ?? new Set();
    this.captured.set(kind, handlers.add(handler));
    return () => {
      handlers.delete(handler);
    };
  }

  private run(handler: CapturedHandler, packet: VoicePacket): Promise<void> | undefined {
    try {
      const pending = handler.run(packet);
      if (!(pending instanceof Promise)) return undefined;
      return pending.then(
        () => undefined,
        (err: unknown) => this.reportHandlerError(packet, err),
      );
    } catch (err) {
      this.reportHandlerError(packet, err);
      return undefined;
    }
  }

  private reportHandlerError(packet: VoicePacket, err: unknown): void {
    this.push(Route.Critical, pipelineError(packet.contextId, err));
  }
}

export interface Attempt {
  readonly candidate: FailoverCandidate;
  readonly plugin: VoicePlugin;
  readonly bus: CandidateBus;
  phase: "initializing" | "replaying" | "live";
  initError: VoiceErrorPacket | null;
}

export abstract class FailoverPool implements VoicePlugin {
  protected bus: PipelineBus | null = null;
  protected current: Attempt | null = null;
  protected readonly breaker: ProviderCircuitBreaker;
  private readonly candidates: readonly FailoverCandidate[];
  private readonly idle = new Map<string, VoicePlugin>();
  private readonly attempted = new Set<string>();
  private readonly subscriptions: Array<() => void> = [];
  private config: PluginConfig = {};
  private transition: Promise<void> | null = null;
  private lastActiveId: string;
  private closed = true;
  private bindPlugin: ((plugin: VoicePlugin) => void)[] = [];

  protected abstract readonly slot: "stt" | "tts" | "duplex";
  protected abstract readonly capturedKinds: ReadonlySet<string>;

  constructor(opts: FailoverPoolOptions) {
    const [primary] = opts.candidates;
    if (!primary) throw new Error("A failover pool needs at least one candidate");
    if (new Set(opts.candidates.map(({ id }) => id)).size !== opts.candidates.length) {
      throw new Error("Failover candidate ids must be unique");
    }
    this.candidates = opts.candidates;
    this.lastActiveId = primary.id;
    this.breaker = opts.breaker ?? new ProviderCircuitBreaker();
  }

  get audioCapabilities(): VoicePlugin["audioCapabilities"] {
    return this.activePlugin().audioCapabilities;
  }

  bindIuLedger(ledger: Parameters<NonNullable<VoicePlugin["bindIuLedger"]>>[0]): void {
    this.bindPlugin.push((plugin) => plugin.bindIuLedger?.(ledger));
  }

  bindTranscriptViews(views: Parameters<NonNullable<VoicePlugin["bindTranscriptViews"]>>[0]): void {
    this.bindPlugin.push((plugin) => plugin.bindTranscriptViews?.(views));
  }

  bindIsListening(isListening: () => boolean): void {
    this.bindPlugin.push((plugin) => plugin.bindIsListening?.(isListening));
  }

  async prewarm(): Promise<void> {
    await this.activePlugin().prewarm?.();
  }

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.bus = bus;
    this.config = config;
    this.closed = false;
    this.attempted.clear();
    this.subscribe(bus);
    const outcome = await this.activateNext(bus, true);
    if (outcome instanceof Error) {
      await this.close();
      throw outcome;
    }
    if (!outcome) return;
    this.lastActiveId = outcome.candidate.id;
    outcome.phase = "replaying";
    await this.replayThenGoLive(outcome);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    this.onClose();
    const { current } = this;
    this.current = null;
    if (current) await discard(current);
    await this.transition;
    this.bus = null;
    this.bindPlugin = [];
  }

  protected abstract subscribe(bus: PipelineBus): void;
  protected abstract handleOutput(bus: PipelineBus, attempt: Attempt, route: Route, packet: VoicePacket): void;
  protected abstract isProviderError(packet: VoicePacket): packet is VoiceErrorPacket;
  protected abstract categorize(err: unknown): ErrorCategory;
  protected abstract replayThenGoLive(attempt: Attempt): Promise<void> | void;
  protected abstract onExhausted(bus: PipelineBus, cause: VoiceErrorPacket): void;
  protected onClose(): void {}

  protected listen<K extends string>(bus: PipelineBus, kind: K, handler: (pkt: PacketByKind<K>) => void): void {
    this.subscriptions.push(bus.on(kind, handler as (pkt: PacketByKind<K>) => undefined));
  }

  protected listenSerially<K extends string>(
    bus: PipelineBus,
    kind: K,
    handler: (pkt: PacketByKind<K>) => Promise<void> | undefined,
  ): void {
    this.subscriptions.push(bus.on(kind, handler, { serial: true }));
  }

  protected configFor(candidate: FailoverCandidate, _plugin: VoicePlugin, config: PluginConfig): PluginConfig {
    return { ...config, ...candidate.config };
  }

  protected beforeReplacement(): Promise<void> | void {}

  protected activePlugin(): VoicePlugin {
    return this.current?.plugin ?? this.idlePlugin(this.candidates[0]!);
  }

  protected idlePlugins(): VoicePlugin[] {
    return this.candidates.map((candidate) => this.idlePlugin(candidate));
  }

  protected goLive(attempt: Attempt): void {
    if (!attempt.bus.retired) attempt.phase = "live";
  }

  protected recordSuccess(attempt: Attempt): void {
    this.attempted.clear();
    this.breaker.recordSuccess(attempt.candidate);
  }

  protected failOver(attempt: Attempt, cause: VoiceErrorPacket): boolean {
    this.recordFailure(attempt.candidate, cause.category);
    if (!this.nextCandidate()) {
      this.attempted.clear();
      return false;
    }
    this.current = null;
    attempt.bus.retire();
    this.beginTransition(async (bus) => {
      await closeQuietly(attempt.plugin);
      await this.beforeReplacement();
      await this.replace(bus, cause);
    });
    return true;
  }

  protected reviveIfDown(contextId: string): void {
    if (this.current || this.transition || this.closed || !this.nextCandidate()) return;
    this.beginTransition((bus) =>
      this.replace(bus, {
        ...pipelineError(contextId, new Error(`every ${this.slot} provider is unavailable`)),
        kind: `${this.slot === "duplex" ? "llm" : this.slot}.error`,
        component: this.slot === "duplex" ? "bridge" : this.slot,
      }),
    );
  }

  private beginTransition(run: (bus: PipelineBus) => Promise<void>): void {
    const { bus, transition: previous } = this;
    if (!bus) return;
    const transition = run(bus)
      .catch((err: unknown) => bus.push(Route.Critical, pipelineError("", err)))
      .then(() => previous)
      .then(() => {
        if (this.transition === transition) this.transition = null;
      });
    this.transition = transition;
  }

  private async replace(bus: PipelineBus, cause: VoiceErrorPacket): Promise<void> {
    const outcome = await this.activateNext(bus);
    if (!outcome) return;
    if (outcome instanceof Error) {
      this.attempted.clear();
      this.onExhausted(bus, cause);
      return;
    }
    const { id } = outcome.candidate;
    bus.push(
      Route.Background,
      make.metric(cause.contextId, `failover.${this.slot}.switched`, `${this.lastActiveId}->${id}`),
    );
    this.lastActiveId = id;
    outcome.phase = "replaying";
    await this.replayThenGoLive(outcome);
  }

  private async activateNext(bus: PipelineBus, evenIfAllBlocked = false): Promise<Attempt | Error | null> {
    let failure = new Error(`every ${this.slot} provider is unavailable`);
    const next = (): FailoverCandidate | undefined => this.nextCandidate(evenIfAllBlocked);
    for (let candidate = next(); candidate; candidate = next()) {
      if (this.closed) return null;
      const attempt = this.createAttempt(bus, candidate);
      this.current = attempt;
      let category: ErrorCategory | null = null;
      try {
        for (const bind of this.bindPlugin) bind(attempt.plugin);
        await attempt.plugin.initialize(attempt.bus, this.configFor(candidate, attempt.plugin, this.config));
        if (attempt.initError) {
          failure = attempt.initError.cause;
          category = attempt.initError.category;
        }
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
        category = this.categorize(err);
      }
      if (this.closed) {
        await discard(attempt);
        return null;
      }
      if (category === null) return attempt;
      this.current = null;
      this.recordFailure(candidate, category);
      await discard(attempt);
    }
    return this.closed ? null : failure;
  }

  private createAttempt(bus: PipelineBus, candidate: FailoverCandidate): Attempt {
    const plugin = this.idlePlugin(candidate);
    this.idle.delete(candidate.id);
    const attempt: Attempt = {
      candidate,
      plugin,
      bus: new CandidateBus(bus, this.capturedKinds, (route, packet) => {
        if (attempt.phase === "initializing" && this.isProviderError(packet)) {
          attempt.initError ??= packet;
          return;
        }
        this.handleOutput(bus, attempt, route, packet);
      }),
      phase: "initializing",
      initError: null,
    };
    return attempt;
  }

  private nextCandidate(evenIfAllBlocked = false): FailoverCandidate | undefined {
    const untried = this.candidates.filter(({ id }) => !this.attempted.has(id));
    return untried.find((candidate) => this.breaker.isAvailable(candidate)) ?? (evenIfAllBlocked ? untried[0] : undefined);
  }

  private recordFailure(candidate: FailoverCandidate, category: ErrorCategory): void {
    this.attempted.add(candidate.id);
    this.breaker.recordFailure(candidate, category);
  }

  private idlePlugin(candidate: FailoverCandidate): VoicePlugin {
    const plugin = this.idle.get(candidate.id) ?? candidate.createPlugin();
    this.idle.set(candidate.id, plugin);
    return plugin;
  }
}

async function discard(attempt: Attempt): Promise<void> {
  attempt.bus.retire();
  await closeQuietly(attempt.plugin);
}

async function closeQuietly(plugin: VoicePlugin): Promise<void> {
  try {
    await plugin.close();
  } catch {
    return;
  }
}

function pipelineError(contextId: string, err: unknown): PipelineErrorPacket {
  return {
    kind: "pipeline.error",
    contextId,
    timestampMs: Date.now(),
    component: "pipeline",
    category: ErrorCategory.InternalFault,
    cause: err instanceof Error ? err : new Error(String(err)),
    isRecoverable: true,
  };
}
