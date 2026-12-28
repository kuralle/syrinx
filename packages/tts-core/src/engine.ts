import {
  assertAudioPayload,
  audioBytesPerSample,
  categorizeTtsError,
  concatBytes,
  isRecoverable,
  Route,
  toError,
  type AudioFormat,
  type TextToSpeechAudioPacket,
  type TextToSpeechEndPacket,
  type TtsErrorPacket,
} from "@kuralle-syrinx/core";
import type { SocketData } from "@kuralle-syrinx/ws";

import type { AttributionKey, PacketSink, TimerHandle, TimerPort, Transport, WireEvent, WireProtocol } from "./types.js";

const EMPTY = new Uint8Array(0);
const MAX_CANCELLED_CONTEXTS = 256;

function boundedAdd(set: Set<string>, value: string, cap: number): void {
  set.add(value);
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

const defaultTimer: TimerPort = {
  set: (ms, fn) => setTimeout(fn, ms),
  clear: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface TtsEngineDeps {
  readonly protocol: WireProtocol;
  readonly transport: Transport;
  readonly sink: PacketSink;
  readonly format: AudioFormat;
  readonly sampleRateHz: number;
  readonly provider: { readonly name: string; readonly model: string; readonly region?: string };
  readonly finishTimeoutMs: number;
  readonly metricPrefix: string;
  readonly timer?: TimerPort;
  readonly now?: () => number;
}

export interface TtsEngine {
  onText(text: string, contextId: string): Promise<void>;
  onDone(contextId: string): Promise<void>;
  onInterrupt(): void;
  onMessage(data: SocketData, isBinary: boolean): void;
  onConnectionLost(error: Error): void;
  close(): Promise<void>;
}

export function createTtsEngine(deps: TtsEngineDeps): TtsEngine {
  return new TtsEngineImpl(deps);
}

class TtsEngineImpl implements TtsEngine {
  private readonly keyToContext = new Map<AttributionKey, string>();
  private readonly contextKeys = new Map<string, Set<AttributionKey>>();
  private readonly cancelledContexts = new Set<string>();
  private readonly carry = new Map<AttributionKey, Uint8Array>();
  private readonly pendingEnd = new Set<string>();
  private readonly finishTimers = new Map<string, TimerHandle>();
  private closed = false;
  private readonly timer: TimerPort;
  private readonly now: () => number;

  constructor(private readonly deps: TtsEngineDeps) {
    this.timer = deps.timer ?? defaultTimer;
    this.now = deps.now ?? (() => Date.now());
  }

  async onText(text: string, contextId: string): Promise<void> {
    if (!text.trim()) return;
    if (this.cancelledContexts.has(contextId)) return;
    const { key } = this.deps.protocol.attributionFor(contextId);
    this.track(key, contextId);
    if (!(await this.awaitReady(contextId, key))) {
      this.untrack(key);
      return;
    }
    const frames = this.deps.protocol.encodeText(key, text);
    if (frames.length === 0) {
      this.untrack(key);
      return;
    }
    for (const frame of frames) {
      if (!this.trySendNow(frame, contextId)) {
        this.untrack(key);
        return;
      }
    }
  }

  async onDone(contextId: string): Promise<void> {
    if (this.cancelledContexts.has(contextId)) return;
    const activeKeys = [...(this.contextKeys.get(contextId) ?? [])];
    for (const frame of this.deps.protocol.encodeFinish(contextId, activeKeys)) {
      if (await this.awaitReady(contextId)) this.trySendNow(frame, contextId);
    }
    if (this.isAbandoned(contextId)) return;
    this.pendingEnd.add(contextId);
    for (const key of activeKeys) {
      for (const event of this.deps.protocol.finishRequested?.(key) ?? []) this.dispatch(event);
    }
    if (this.deps.finishTimeoutMs > 0 && this.hasActiveKeys(contextId)) {
      this.scheduleFinishTimeout(contextId);
    }
    this.tryEmitEnd(contextId);
  }

  onInterrupt(): void {
    const contexts = new Set<string>([...this.contextKeys.keys(), ...this.pendingEnd]);
    for (const contextId of contexts) this.cancelContext(contextId);
  }

  onMessage(data: SocketData, isBinary: boolean): void {
    let events: readonly WireEvent[];
    try {
      events = this.deps.protocol.decode(data, isBinary);
    } catch (err) {
      this.failAll(toError(err));
      return;
    }
    for (const event of events) this.dispatch(event);
  }

  private dispatch(event: WireEvent): void {
    switch (event.type) {
      case "audio":
        this.handleAudio(event.key, event.pcm);
        return;
      case "utterance_end":
        this.handleUtteranceEnd(event.key);
        return;
      case "context_end":
        this.handleContextEnd(event.key);
        return;
      case "cancelled":
        this.handleCancelled(event.key);
        return;
      case "error":
        this.handleError(event.key, event.error, event.endsContext ?? false);
        return;
      case "sideband": {
        const contextId = this.keyToContext.get(event.key);
        if (contextId === undefined) return;
        this.deps.sink.push(event.route, event.build(contextId, this.now()));
        return;
      }
      case "ignore":
        return;
    }
  }

  onConnectionLost(error: Error): void {
    this.failAll(error);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pendingEnd.clear();
    this.cancelledContexts.clear();
    this.keyToContext.clear();
    this.contextKeys.clear();
    this.carry.clear();
    for (const handle of this.finishTimers.values()) this.timer.clear(handle);
    this.finishTimers.clear();
    try {
      for (const frame of this.deps.protocol.encodeClose()) {
        await this.deps.transport.ensureReady();
        this.deps.transport.send(frame);
      }
    } catch {
    }
    await this.deps.transport.close();
  }

  private handleAudio(key: AttributionKey, pcm: Uint8Array): void {
    const contextId = this.keyToContext.get(key);
    if (contextId === undefined || this.cancelledContexts.has(contextId)) return;
    if (pcm.byteLength === 0) return;

    if (this.pendingEnd.has(contextId) && this.deps.finishTimeoutMs > 0) {
      this.scheduleFinishTimeout(contextId);
    }

    const prev = this.carry.get(key) ?? EMPTY;
    const buf = prev.byteLength === 0 ? pcm : concatBytes(prev, pcm);
    const wholeLen = buf.byteLength - (buf.byteLength % audioBytesPerSample(this.deps.format.encoding));
    if (wholeLen > 0) {
      const audio = buf.subarray(0, wholeLen);
      try {
        assertAudioPayload(this.deps.format, audio);
      } catch (err) {
        this.emitError(contextId, toError(err));
        return;
      }
      const packet: TextToSpeechAudioPacket = {
        kind: "tts.audio",
        contextId,
        timestampMs: this.now(),
        audio,
        encoding: this.deps.format.encoding,
        sampleRateHz: this.deps.sampleRateHz,
        provider: {
          name: this.deps.provider.name,
          model: this.deps.provider.model,
          region: this.deps.provider.region ?? "global",
          cancelled: false,
        },
      };
      this.deps.sink.push(Route.Media, packet);
    }
    this.carry.set(key, wholeLen < buf.byteLength ? buf.subarray(wholeLen) : EMPTY);
  }

  private handleUtteranceEnd(key: AttributionKey): void {
    const contextId = this.keyToContext.get(key);
    this.untrack(key);
    if (contextId === undefined) return;
    if (this.cancelledContexts.has(contextId)) {
      this.clearCancelledIfDrained(contextId);
      return;
    }
    this.tryEmitEnd(contextId);
  }

  private handleContextEnd(key: AttributionKey): void {
    const contextId = this.keyToContext.get(key);
    this.untrack(key);
    if (contextId === undefined) return;
    if (this.cancelledContexts.has(contextId)) {
      this.clearCancelledIfDrained(contextId);
      return;
    }
    this.endContextNow(contextId);
  }

  private handleCancelled(key: AttributionKey): void {
    const contextId = this.keyToContext.get(key);
    this.untrack(key);
    if (contextId !== undefined && this.cancelledContexts.has(contextId)) this.clearCancelledIfDrained(contextId);
  }

  private handleError(key: AttributionKey | null, error: Error, endsContext: boolean): void {
    if (key === null) {
      this.emitError("", error);
      return;
    }
    const contextId = this.keyToContext.get(key);
    if (contextId === undefined) return;
    this.untrack(key);
    if (this.cancelledContexts.has(contextId)) {
      this.clearCancelledIfDrained(contextId);
      return;
    }
    this.emitError(contextId, error);
    if (endsContext) this.endContextNow(contextId);
    else this.tryEmitEnd(contextId);
  }

  private clearCancelledIfDrained(contextId: string): void {
    if (!this.hasActiveKeys(contextId)) this.cancelledContexts.delete(contextId);
  }

  private endContextNow(contextId: string): void {
    this.pendingEnd.delete(contextId);
    this.clearFinishTimeout(contextId);
    this.emitEnd(contextId);
  }

  private track(key: AttributionKey, contextId: string): void {
    this.keyToContext.set(key, contextId);
    let keys = this.contextKeys.get(contextId);
    if (!keys) {
      keys = new Set();
      this.contextKeys.set(contextId, keys);
    }
    keys.add(key);
  }

  private untrack(key: AttributionKey): void {
    const contextId = this.keyToContext.get(key);
    this.keyToContext.delete(key);
    this.carry.delete(key);
    if (contextId === undefined) return;
    const keys = this.contextKeys.get(contextId);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) this.contextKeys.delete(contextId);
  }

  private hasActiveKeys(contextId: string): boolean {
    return (this.contextKeys.get(contextId)?.size ?? 0) > 0;
  }

  private cancelContext(contextId: string): void {
    boundedAdd(this.cancelledContexts, contextId, MAX_CANCELLED_CONTEXTS);
    this.pendingEnd.delete(contextId);
    this.clearFinishTimeout(contextId);
    for (const key of [...(this.contextKeys.get(contextId) ?? [])]) {
      for (const frame of this.deps.protocol.encodeCancel(key, contextId)) {
        try {
          this.deps.transport.send(frame);
        } catch (err) {
          this.emitError(contextId, toError(err));
        }
      }
    }
  }

  private tryEmitEnd(contextId: string): void {
    if (!this.pendingEnd.has(contextId)) return;
    if (this.hasActiveKeys(contextId)) return;
    this.pendingEnd.delete(contextId);
    this.clearFinishTimeout(contextId);
    this.cancelledContexts.delete(contextId);
    this.emitEnd(contextId);
  }

  private failAll(error: Error): void {
    const contexts = new Set<string>([...this.contextKeys.keys(), ...this.pendingEnd]);
    this.pendingEnd.clear();
    this.contextKeys.clear();
    this.keyToContext.clear();
    this.carry.clear();
    let emitted = 0;
    for (const contextId of contexts) {
      this.clearFinishTimeout(contextId);
      if (this.cancelledContexts.has(contextId)) continue;
      this.emitError(contextId, error);
      emitted += 1;
    }
    this.cancelledContexts.clear();
    if (emitted === 0 && contexts.size === 0) this.emitError("", error);
  }

  private scheduleFinishTimeout(contextId: string): void {
    this.clearFinishTimeout(contextId);
    const handle = this.timer.set(this.deps.finishTimeoutMs, () => {
      this.finishTimers.delete(contextId);
      if (!this.pendingEnd.has(contextId) && !this.hasActiveKeys(contextId)) return;
      this.emitMetric(contextId, `${this.deps.metricPrefix}.finish_timeout`, String(this.deps.finishTimeoutMs));
      this.pendingEnd.delete(contextId);
      for (const key of [...(this.contextKeys.get(contextId) ?? [])]) {
        for (const event of this.deps.protocol.finishTimedOut?.(key) ?? []) this.dispatch(event);
        this.untrack(key);
      }
      this.cancelledContexts.delete(contextId);
      this.emitEnd(contextId);
    });
    this.finishTimers.set(contextId, handle);
  }

  private clearFinishTimeout(contextId: string): void {
    const handle = this.finishTimers.get(contextId);
    if (handle === undefined) return;
    this.timer.clear(handle);
    this.finishTimers.delete(contextId);
  }

  private isAbandoned(contextId: string, key?: AttributionKey): boolean {
    return this.closed || this.cancelledContexts.has(contextId) || (key !== undefined && !this.keyToContext.has(key));
  }

  private async awaitReady(contextId: string, key?: AttributionKey): Promise<boolean> {
    try {
      await this.deps.transport.ensureReady();
      return !this.isAbandoned(contextId, key);
    } catch (err) {
      if (!this.isAbandoned(contextId, key)) this.emitError(contextId, toError(err));
      return false;
    }
  }

  private trySendNow(frame: SocketData, contextId: string): boolean {
    try {
      this.deps.transport.send(frame);
      return true;
    } catch (err) {
      this.emitError(contextId, toError(err));
      return false;
    }
  }

  private emitEnd(contextId: string): void {
    this.deps.sink.push(Route.Main, {
      kind: "tts.end",
      contextId,
      timestampMs: this.now(),
    } satisfies TextToSpeechEndPacket);
  }

  private emitError(contextId: string, err: Error): void {
    const category = categorizeTtsError(err);
    const packet: TtsErrorPacket = {
      kind: "tts.error",
      contextId,
      timestampMs: this.now(),
      component: "tts",
      category,
      cause: err,
      isRecoverable: isRecoverable(category),
    };
    this.deps.sink.push(Route.Critical, packet);
  }

  private emitMetric(contextId: string, name: string, value: string): void {
    this.deps.sink.push(Route.Background, {
      kind: "metric.conversation",
      contextId,
      timestampMs: this.now(),
      name,
      value,
    });
  }
}
