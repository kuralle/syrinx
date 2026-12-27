import {
  assertAudioPayload,
  audioBytesPerSample,
  categorizeSttError,
  isRecoverable,
  RingBuffer,
  Route,
  toError,
  type AudioFormat,
  type SttErrorPacket,
  type SttInterimPacket,
  type SttFinalizeStatusPacket,
  type SttResultPacket,
} from "@kuralle-syrinx/core";
import type { SocketData } from "@kuralle-syrinx/ws";

import type { PacketSink, SttEvent, SttWireProtocol, Transport } from "./types.js";

export interface SttEngineDeps {
  readonly protocol: SttWireProtocol;
  readonly transport: Transport;
  readonly sink: PacketSink;
  readonly provider: { readonly name: string; readonly model: string; readonly region?: string };
  readonly emitEosOnFinal: boolean;
  readonly language: string;
  readonly format?: AudioFormat;
  readonly now?: () => number;
}

export interface SttEngine {
  onAudio(audio: Uint8Array, contextId?: string): Promise<boolean>;
  onFinalize(contextId?: string): Promise<void>;
  onTurnChange(contextId: string): void;
  onInterrupt(): void;
  onMessage(data: SocketData, isBinary: boolean): void;
  onConnectionLost(error: Error): void;
  close(): Promise<void>;
  readonly currentContextId: string;
}

export function createSttEngine(deps: SttEngineDeps): SttEngine {
  return new SttEngineImpl(deps);
}

const MAX_PENDING_AUDIO_FRAMES = 256;
const CLOSE_DRAIN_TIMEOUT_MS = 1_000;

interface PendingAudioFrame {
  readonly seq: number;
  readonly contextId: string;
  readonly audio: Uint8Array;
}

interface PendingFinalize {
  readonly contextId: string;
  readonly throughSeq: number;
}

class SttEngineImpl implements SttEngine {
  private contextId = "";
  private readonly billedDurationByContextId = new Map<string, number>();
  private readonly sentBytesByContextId = new Map<string, number>();
  private readonly billedBytesByContextId = new Map<string, number>();
  private readonly pendingAudio = new RingBuffer<PendingAudioFrame>(MAX_PENDING_AUDIO_FRAMES);
  private readonly pendingFinalizes = new RingBuffer<PendingFinalize>(Infinity);
  private opQueue: Promise<void> = Promise.resolve();
  private queuedDrain: Promise<void> | null = null;
  private acceptedAudioSeq = 0;
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly deps: SttEngineDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.deps.protocol.attach?.({
      emit: (event) => this.dispatch(event),
      reset: () => {
        this.deps.transport.reset?.();
      },
    });
  }

  get currentContextId(): string {
    return this.contextId;
  }

  onAudio(audio: Uint8Array, contextId?: string): Promise<boolean> {
    if (contextId) this.contextId = contextId;
    if (audio.byteLength === 0) return Promise.resolve(true);
    try {
      if (this.deps.format) assertAudioPayload(this.deps.format, audio);
    } catch (err) {
      this.emitError(this.contextId, toError(err));
      return Promise.resolve(false);
    }
    this.acceptedAudioSeq += 1;
    const evicted = this.pendingAudio.push({ seq: this.acceptedAudioSeq, contextId: this.contextId, audio });
    if (evicted) this.emitPendingAudioDropped(evicted.contextId);
    return this.scheduleDrain().then(
      () => true,
      () => false,
    );
  }

  onFinalize(contextId?: string): Promise<void> {
    this.pendingFinalizes.push({ contextId: contextId ?? this.contextId, throughSeq: this.acceptedAudioSeq });
    return this.scheduleDrain().catch(() => undefined);
  }

  private scheduleDrain(): Promise<void> {
    if (this.queuedDrain) return this.queuedDrain;
    const drain = this.opQueue.then(async () => {
      this.queuedDrain = null;
      try {
        await this.deps.transport.ensureReady();
        this.flushPending();
      } catch (err) {
        this.emitError(this.contextId, toError(err));
        throw err;
      }
    });
    this.queuedDrain = drain;
    this.opQueue = drain.catch(() => undefined);
    return drain;
  }

  private flushPending(): void {
    if (this.closed) return;
    const protocolReady = !this.deps.protocol.isReady || this.deps.protocol.isReady();
    for (;;) {
      const frame = this.pendingAudio.peek();
      const finalize = this.pendingFinalizes.peek();
      if (finalize && (!frame || frame.seq > finalize.throughSeq)) {
        this.sendFinalize(finalize.contextId);
        this.pendingFinalizes.shift();
        continue;
      }
      if (!frame || !protocolReady) return;
      for (const data of this.encodeAudioOrDiscard(frame.audio)) this.deps.transport.send(data);
      this.pendingAudio.shift();
      this.recordSentBytes(frame.contextId, frame.audio.byteLength);
    }
  }

  private sendFinalize(contextId: string): void {
    if (this.deps.transport.isReady === false) return;
    for (const frame of this.deps.protocol.encodeFinalize(contextId)) {
      this.deps.transport.send(frame);
    }
    this.deps.protocol.onFinalizeSent?.(contextId);
  }

  private emitPendingAudioDropped(contextId: string): void {
    this.deps.sink.push(Route.Background, {
      kind: "metric.conversation",
      contextId,
      timestampMs: this.now(),
      name: "stt.pending_audio_dropped",
      value: "1",
    });
  }

  onTurnChange(nextContextId: string): void {
    this.contextId = nextContextId;
  }

  onInterrupt(): void {
    if (this.contextId) this.clearContextBilling(this.contextId);
    this.contextId = "";
  }

  onMessage(data: SocketData, isBinary: boolean): void {
    let events: readonly SttEvent[];
    try {
      events = this.deps.protocol.decode(data, isBinary);
    } catch (err) {
      this.emitError(this.contextId, toError(err));
      return;
    }
    for (const event of events) this.dispatch(event);
    try {
      this.flushPending();
    } catch (err) {
      this.emitError(this.contextId, toError(err));
    }
  }

  private encodeAudioOrDiscard(audio: Uint8Array): readonly SocketData[] {
    try {
      return this.deps.protocol.encodeAudio?.(audio) ?? [audio];
    } catch (err) {
      this.pendingAudio.shift();
      throw err;
    }
  }

  private recordSentBytes(contextId: string, byteLength: number): void {
    if (!contextId || byteLength <= 0) return;
    this.sentBytesByContextId.set(contextId, (this.sentBytesByContextId.get(contextId) ?? 0) + byteLength);
  }

  private clearContextBilling(contextId: string): void {
    this.billedDurationByContextId.delete(contextId);
    this.sentBytesByContextId.delete(contextId);
    this.billedBytesByContextId.delete(contextId);
  }

  onConnectionLost(error: Error): void {
    this.deps.protocol.onConnectionLost?.();
    this.emitError(this.contextId, error);
  }

  async close(): Promise<void> {
    await this.drainBeforeClose();
    this.closed = true;
    this.billedDurationByContextId.clear();
    this.sentBytesByContextId.clear();
    this.billedBytesByContextId.clear();
    this.pendingAudio.clear();
    this.pendingFinalizes.clear();
    await this.sendCloseFrames().catch(() => undefined);
    await this.deps.transport.close();
  }

  private async sendCloseFrames(): Promise<void> {
    const frames = this.deps.protocol.encodeClose?.() ?? [];
    if (frames.length === 0) return;
    await this.deps.transport.ensureReady();
    if (this.deps.transport.isReady === false) return;
    for (const frame of frames) this.deps.transport.send(frame);
  }

  private async drainBeforeClose(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_DRAIN_TIMEOUT_MS);
    });
    await Promise.race([this.opQueue, deadline]);
    clearTimeout(timer);
  }

  private dispatch(event: SttEvent): void {
    switch (event.type) {
      case "interim":
        this.handleInterim(event);
        return;
      case "final":
        this.handleFinal(event);
        return;
      case "speech_started":
        this.handleSpeechStarted(event);
        return;
      case "partial":
        this.handlePartial(event);
        return;
      case "eos_interim":
        this.handleEosInterim(event);
        return;
      case "eos_retracted":
        this.handleEosRetracted(event);
        return;
      case "turn_complete":
        this.handleTurnComplete(event);
        return;
      case "error":
        this.emitError(event.contextId || this.contextId, event.error);
        return;
      case "finalize_status":
        this.deps.sink.push(Route.Main, {
          kind: "stt.finalize_status",
          contextId: event.contextId,
          timestampMs: this.now(),
          status: event.status,
        } satisfies SttFinalizeStatusPacket);
        return;
      case "ignore":
        return;
    }
  }

  private handleTurnComplete(event: Extract<SttEvent, { type: "turn_complete" }>): void {
    const text = event.text.trim();
    if (!text) return;
    const contextId = event.contextId || this.contextId;
    this.deps.sink.push(Route.Main, {
      kind: "eos.turn_complete",
      contextId,
      timestampMs: this.now(),
      text,
      transcripts: [],
      endpointingOwner: "provider_stt",
      endpointingReason: "end_of_speech",
    });
    this.clearContextBilling(contextId);
  }

  private handleInterim(event: Extract<SttEvent, { type: "interim" }>): void {
    const text = event.text.trim();
    if (!text) return;
    const contextId = event.contextId || this.contextId;
    const packet: SttInterimPacket = {
      kind: "stt.interim",
      contextId,
      timestampMs: this.now(),
      text,
    };
    this.deps.sink.push(Route.Main, packet);
  }

  private handlePartial(event: Extract<SttEvent, { type: "partial" }>): void {
    const text = event.text.trim();
    if (!text) return;
    const contextId = event.contextId || this.contextId;
    const packet: Record<string, unknown> = {
      kind: "stt.partial",
      contextId,
      timestampMs: this.now(),
      text,
    };
    if (event.wordTimings !== undefined) packet["wordTimings"] = event.wordTimings;
    this.deps.sink.push(Route.Main, packet);
  }

  private handleSpeechStarted(event: Extract<SttEvent, { type: "speech_started" }>): void {
    const contextId = event.contextId || this.contextId;
    this.deps.sink.push(Route.Main, {
      kind: "vad.speech_started",
      contextId,
      timestampMs: this.now(),
      confidence: 1,
    });
  }

  private handleEosInterim(event: Extract<SttEvent, { type: "eos_interim" }>): void {
    const text = event.text.trim();
    if (!text) return;
    const contextId = event.contextId || this.contextId;
    this.deps.sink.push(Route.Main, {
      kind: "eos.interim",
      contextId,
      timestampMs: this.now(),
      text,
    });
  }

  private handleEosRetracted(event: Extract<SttEvent, { type: "eos_retracted" }>): void {
    const contextId = event.contextId || this.contextId;
    this.deps.sink.push(Route.Main, {
      kind: "eos.retracted",
      contextId,
      timestampMs: this.now(),
    });
  }

  private handleFinal(event: Extract<SttEvent, { type: "final" }>): void {
    const text = event.text.trim();
    if (!text) return;
    const contextId = event.contextId || this.contextId;
    const providerBase = {
      name: this.deps.provider.name,
      model: this.deps.provider.model,
      region: this.deps.provider.region ?? "global",
    };
    const packet: SttResultPacket = {
      kind: "stt.result",
      contextId,
      timestampMs: this.now(),
      text,
      confidence: event.confidence ?? 0,
      language: event.language ?? this.deps.language,
      provider: event.provider ? { ...providerBase, ...event.provider } : providerBase,
      isTurnFinal: Boolean(event.speechFinal),
    };
    this.deps.sink.push(Route.Main, packet);
    this.emitSttUsage(contextId, event.audioSeconds);
    if (event.speechFinal) {
      if (this.deps.emitEosOnFinal) {
        this.deps.sink.push(Route.Main, {
          kind: "eos.turn_complete",
          contextId,
          timestampMs: this.now(),
          text,
          transcripts: [],
          endpointingOwner: "provider_stt",
          endpointingReason: "end_of_speech",
        });
      }
      this.clearContextBilling(contextId);
    }
  }

  private emitSttUsage(contextId: string, duration: number | undefined): void {
    if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
      const billed = this.billedDurationByContextId.get(contextId) ?? 0;
      const audioSeconds = duration - billed;
      if (audioSeconds <= 0) return;
      this.billedDurationByContextId.set(contextId, duration);
      this.billedBytesByContextId.set(contextId, this.sentBytesByContextId.get(contextId) ?? 0);
      this.deps.sink.push(Route.Background, {
        kind: "usage.recorded",
        contextId,
        timestampMs: this.now(),
        stage: "stt",
        provider: this.deps.provider.name,
        model: this.deps.provider.model,
        audioSeconds,
      });
      return;
    }

    const format = this.deps.format;
    if (!format || format.sampleRateHz <= 0) return;
    const sent = this.sentBytesByContextId.get(contextId) ?? 0;
    const billedBytes = this.billedBytesByContextId.get(contextId) ?? 0;
    const newBytes = sent - billedBytes;
    if (newBytes <= 0) return;
    this.billedBytesByContextId.set(contextId, sent);
    const audioSeconds = newBytes / audioBytesPerSample(format.encoding) / format.sampleRateHz;
    this.deps.sink.push(Route.Background, {
      kind: "usage.recorded",
      contextId,
      timestampMs: this.now(),
      stage: "stt",
      provider: this.deps.provider.name,
      model: this.deps.provider.model,
      audioSeconds,
    });
  }

  private emitError(contextId: string, err: Error): void {
    const category = categorizeSttError(err);
    const packet: SttErrorPacket = {
      kind: "stt.error",
      contextId,
      timestampMs: this.now(),
      component: "stt",
      category,
      cause: err,
      isRecoverable: isRecoverable(category),
    };
    this.deps.sink.push(Route.Critical, packet);
  }
}
