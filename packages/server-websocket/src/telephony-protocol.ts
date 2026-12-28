import {
  encodeBase64,
  Route,
  type AudioEncoding,
  type AudioFormat,
  type DtmfReceivedPacket,
  type VoiceAgentSession,
} from "@kuralle-syrinx/core";
import {
  closeStreamingResamplers,
  type StreamingPcm16Resampler,
} from "@kuralle-syrinx/core/audio";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";
import { BackgroundAudioMixer, type BackgroundAudioConfig } from "./background-audio.js";
import { decodeStrictBase64 } from "./base64.js";
import type { ConnectionErrorCategory, ConnectionProtocol, SessionLink } from "./connection.js";
import { optionalRecord, optionalString, parseJsonRecord, requiredString } from "./json-message.js";
import {
  installTelephonyTurnRotation,
  wireTelephonyOutboundPipeline,
  type TelephonyOutboundHandle,
} from "./outbound-playout-pipeline.js";
import type { PacedPlayoutFrame } from "./paced-playout.js";
import { sendJsonCapped, socketDataToText } from "./socket-io.js";
import { gapValue, optionalNonNegativeIntegerString, optionalPositiveIntegerString } from "./transport-helpers.js";

export interface TelephonyProtocolOptions<TStart> {
  readonly socket: ManagedSocket;
  readonly sessionId: string;
  readonly maxBufferedAmountBytes: number;
  readonly engineSampleRateHz: number;
  readonly outboundFrameDurationMs: number;
  readonly maxQueuedOutputAudioMs: number;
  readonly backgroundAudio?: BackgroundAudioConfig;
  readonly backgroundIdleFrameMs?: number;
  readonly contextId?: (start: TStart) => string;
  readonly onStop?: () => void;
}

export interface CarrierIdentity {
  readonly label: DtmfReceivedPacket["provider"];
  readonly name: string;
  readonly stream: string;
}

export type JsonRecord = Record<string, unknown>;

const DTMF_DIGIT = /^[0-9*#]$/;

export abstract class TelephonyProtocol<TStart> implements ConnectionProtocol {
  readonly initialContextId = "";
  readonly sessionId: string;
  ended = false;
  contextId = "";
  contextBase = "";
  turnCounter = 0;
  protected started = false;
  protected session!: VoiceAgentSession;
  protected readonly resamplers = new Map<string, StreamingPcm16Resampler>();
  private stopped = false;
  private outbound: TelephonyOutboundHandle | null = null;
  private outboundSequence = 0;
  private lastSequence: number | null = null;
  private lastTimestampMs: number | null = null;
  private pendingEndMark = "";
  private readonly pendingMarks = new Set<string>();
  private readonly heardWaiters: Array<() => void> = [];

  constructor(
    protected readonly carrier: CarrierIdentity,
    protected readonly options: TelephonyProtocolOptions<TStart>,
  ) {
    this.sessionId = options.sessionId;
  }

  protected abstract onStart(message: JsonRecord): void;
  protected abstract onMedia(payload: Uint8Array, media: JsonRecord): void;
  protected abstract encodeOutbound(audio: Uint8Array, sampleRateHz: number, encoding: AudioEncoding): Uint8Array[];
  protected abstract mediaMessage(payload: string): unknown;
  protected abstract errorPayload(message: string): unknown;
  protected abstract readonly outboundSampleRateHz: number;

  protected markMessage(_name: string): unknown {
    return undefined;
  }
  protected clearMessage(): unknown {
    return undefined;
  }
  protected flushEncoder(): Uint8Array[] {
    return [];
  }
  protected resetEncoder(): void {}
  protected flushInbound(): void {}
  protected onSequence(_message: JsonRecord): void {}
  protected onWire(_link: SessionLink): void {}

  wire(link: SessionLink): void {
    const { session, disposers } = link;
    const { socket, outboundFrameDurationMs, backgroundAudio, backgroundIdleFrameMs = 20 } = this.options;
    this.session = session;
    this.onWire(link);
    const mixer = backgroundAudio ? new BackgroundAudioMixer(backgroundAudio) : undefined;
    const outbound = wireTelephonyOutboundPipeline({
      session,
      socket,
      disposers,
      outboundFrameDurationMs,
      maxQueuedOutputAudioMs: this.options.maxQueuedOutputAudioMs,
      ...(mixer ? { backgroundAudio: mixer } : {}),
      callbacks: {
        carrierLabel: this.carrier.label,
        getContextId: () => this.contextId,
        isActive: () => this.active,
        encodeFrames: (audio, sampleRateHz, contextId, encoding) =>
          this.markedFrames(contextId, this.encodeOutbound(audio, sampleRateHz, encoding)),
        onInterrupt: (contextId) => this.onInterrupt(contextId),
        onDrain: (contextId, playout, progress) => {
          playout.enqueue(this.mediaFrames(contextId, this.flushEncoder()));
          playout.enqueueControl(() => {
            if (!this.active) return;
            progress.complete(contextId);
            this.onPlayoutDrained(contextId);
          });
        },
        onStop: () => {
          this.stopped = true;
        },
        onClear: () => this.resetEncoder(),
      },
    });
    this.outbound = outbound;
    if (mixer) disposers.push(this.fillPauses(mixer, outbound, backgroundIdleFrameMs));
    installTelephonyTurnRotation(session, disposers, this);
  }

  receive(data: SocketData, isBinary: boolean): void {
    const { name, stream } = this.carrier;
    if (isBinary) throw new Error(`${stream} messages must be JSON text frames`);
    const message = parseJsonRecord(socketDataToText(data), `${stream} message`);
    const event = requiredString(message.event, `${name} event`);
    this.onSequence(message);
    switch (event) {
      case "connected":
        return;
      case "start":
        if (this.stopped) throw new Error(`${name} start event received after stream stop`);
        this.onStart(message);
        this.contextBase = this.contextId;
        this.started = true;
        return;
      case "media":
        return this.onMediaEvent(optionalRecord(message.media, `${name} media`) ?? {});
      case "dtmf":
        return this.onDtmf(message);
      case "hangup":
      case "stop":
        return this.onStop();
      case "mark":
        if (this.markMessage("") !== undefined) return this.onMark(optionalRecord(message.mark, `${name} mark`) ?? {});
    }
    throw new Error(`Unsupported ${stream} event: ${event}`);
  }

  onDisconnect(): void {
    if (this.active) this.flushInbound();
    this.forgetMarks();
    this.outbound?.clearPlayout("disconnect");
    closeStreamingResamplers(this.resamplers);
  }

  drainAndClose(deadlineMs: number): Promise<void> {
    return this.outbound?.drainAndClose(deadlineMs) ?? Promise.resolve();
  }

  errorMessage(_category: ConnectionErrorCategory, message: string): unknown {
    return this.errorPayload(message);
  }

  protected whenHeard(): Promise<void> {
    if (!this.active || this.pendingMarks.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.heardWaiters.push(resolve));
  }

  private forgetMarks(): void {
    this.pendingMarks.clear();
    for (const resolve of this.heardWaiters.splice(0)) resolve();
  }

  protected metric(name: string, value: string, contextId = this.contextId, route = Route.Background): void {
    this.session.bus.push(route, { kind: "metric.conversation", contextId, timestampMs: Date.now(), name, value });
  }

  protected pushAudio(audio: Uint8Array, sampleRateHz: number, encoding?: AudioFormat["encoding"]): void {
    this.session.bus.push(Route.Media, {
      kind: "user.audio_received",
      contextId: this.contextId,
      timestampMs: Date.now(),
      audio,
      sampleRateHz,
      ...(encoding ? { encoding } : {}),
    });
  }

  protected trackSequence(value: unknown, field: string, allowRegression: boolean): void {
    const sequence = optionalPositiveIntegerString(optionalString(value, field), field);
    if (sequence === undefined) return;
    const previous = this.lastSequence;
    if (previous !== null && sequence <= previous) {
      if (!allowRegression) {
        throw new Error(`${field} must increase monotonically: ${String(previous)} -> ${String(sequence)}`);
      }
      this.metric(`${this.carrier.label}.sequence_regression`, JSON.stringify({ previous, actual: sequence }));
      return;
    }
    if (previous !== null && sequence > previous + 1) {
      this.metric(`${this.carrier.label}.sequence_gap`, gapValue(previous + 1, sequence));
    }
    this.lastSequence = sequence;
  }

  protected trackTimestamp(value: unknown, sampleCount: number, sampleRateHz: number): void {
    const { label, name } = this.carrier;
    const field = `${name} media.timestamp`;
    const actual = optionalNonNegativeIntegerString(optionalString(value, field), field);
    if (actual === undefined) return;
    const previous = this.lastTimestampMs;
    if (previous !== null) {
      const expected = previous + Math.round((sampleCount / sampleRateHz) * 1000);
      if (actual < previous) {
        this.metric(`${label}.media_timestamp_regression`, JSON.stringify({ previous, actual }));
      } else if (actual > expected) {
        this.metric(`${label}.media_timestamp_gap`, JSON.stringify({ expected, actual, missedMs: actual - expected }));
      }
    }
    this.lastTimestampMs = actual;
  }

  private fillPauses(mixer: BackgroundAudioMixer, outbound: TelephonyOutboundHandle, frameMs: number): () => void {
    let filledUntilMs = 0;
    const timer = setInterval(() => {
      if (!this.active || !outbound.isIdle()) return;
      const now = Date.now();
      filledUntilMs = Math.max(filledUntilMs, now);
      while (filledUntilMs < now + 2 * frameMs) {
        filledUntilMs += frameMs;
        const frame = mixer.idleFrame(frameMs, this.outboundSampleRateHz);
        if (!frame) return;
        for (const payload of this.encodeOutbound(frame, this.outboundSampleRateHz, "pcm_s16le")) this.sendMedia(payload);
      }
    }, frameMs);
    return () => clearInterval(timer);
  }

  private get active(): boolean {
    return this.started && !this.stopped;
  }

  private onMediaEvent(media: JsonRecord): void {
    const { name } = this.carrier;
    if (this.stopped) return;
    if (!this.started || !this.contextId) throw new Error(`${name} media event received before a valid start event`);
    const payload = optionalString(media.payload, `${name} media.payload`);
    if (!payload) throw new Error(`${name} media event is missing media.payload`);
    this.onMedia(decodeStrictBase64(payload, "media.payload"), media);
  }

  private onDtmf(message: JsonRecord): void {
    const { label, name } = this.carrier;
    if (this.stopped) return;
    const dtmf = optionalRecord(message.dtmf, `${name} dtmf`);
    const rawDigit = optionalString(dtmf?.digit ?? message.digit, `${name} dtmf.digit`) ?? "";
    if (!this.started || !this.contextId) {
      this.metric(`${label}.dtmf.before_start`, rawDigit, "");
      return;
    }
    const digit = rawDigit.trim();
    if (!DTMF_DIGIT.test(digit)) {
      this.metric("dtmf.unparsed", rawDigit);
      return;
    }
    this.session.bus.push(Route.Critical, {
      kind: "dtmf.received",
      contextId: this.contextId,
      timestampMs: Date.now(),
      digit: digit as DtmfReceivedPacket["digit"],
      provider: label,
      rawDigit,
    });
  }

  private onStop(): void {
    this.flushInbound();
    this.ended = true;
    this.stopped = true;
    this.started = false;
    this.forgetMarks();
    this.outbound?.clearPlayout("stop");
    if (this.options.onStop) this.options.onStop();
    else void this.session.close().catch(() => undefined);
  }

  private onMark(mark: JsonRecord): void {
    if (this.stopped) return;
    const { label, name } = this.carrier;
    const markName = optionalString(mark.name, `${name} mark.name`) ?? "";
    this.pendingMarks.delete(markName);
    if (this.pendingMarks.size === 0) this.forgetMarks();
    this.sendPendingEndMark();
    this.metric(`${label}.mark_received`, markName);
  }

  private onInterrupt(contextId: string): void {
    this.forgetMarks();
    this.pendingEndMark = "";
    const clear = this.clearMessage();
    if (clear === undefined) {
      this.metric(`${this.carrier.label}.interrupt_no_playback_clear`, "1", contextId);
    } else if (this.active && this.send(clear)) {
      this.metric(`${this.carrier.label}.clear_sent`, "1", contextId);
    }
  }

  private onPlayoutDrained(contextId: string): void {
    if (this.markMessage("") === undefined) {
      this.metric(`${this.carrier.label}.playout_drained`, "1", contextId);
      return;
    }
    this.pendingEndMark = `${contextId}:end`;
    this.sendPendingEndMark();
  }

  private sendPendingEndMark(): void {
    if (!this.active || !this.pendingEndMark || this.pendingMarks.size > 0) return;
    if (this.send(this.markMessage(this.pendingEndMark))) this.pendingEndMark = "";
  }

  private mediaFrames(contextId: string, payloads: Uint8Array[]): PacedPlayoutFrame[] {
    return payloads.map((payload) => ({ contextId, send: () => !this.stopped && this.sendMedia(payload) }));
  }

  private markedFrames(contextId: string, payloads: Uint8Array[]): PacedPlayoutFrame[] {
    const frames = this.mediaFrames(contextId, payloads);
    this.outboundSequence += 1;
    const markName = `${contextId}:${String(this.outboundSequence)}`;
    const mark = this.markMessage(markName);
    const last = frames.at(-1);
    if (mark === undefined || !last) return frames;
    frames[frames.length - 1] = {
      ...last,
      afterSend: () => {
        if (this.stopped || !this.send(mark)) return;
        this.pendingMarks.add(markName);
        this.metric(`${this.carrier.label}.mark_sent`, markName, contextId);
      },
    };
    return frames;
  }

  private sendMedia(payload: Uint8Array): boolean {
    return this.send(this.mediaMessage(encodeBase64(payload)));
  }

  private send(message: unknown): boolean {
    return sendJsonCapped(this.options.socket, message, this.options.maxBufferedAmountBytes);
  }
}
