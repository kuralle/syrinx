import { Route, type AudioEncoding } from "@kuralle-syrinx/core";
import { pcm16BytesToSamples, pcm16SamplesToBytes, resamplePcm16Streaming } from "@kuralle-syrinx/core/audio";
import type { FetchLike, RescueOptions, TelnyxRestCredentials, WarmTransferSummarizer } from "./carrier-commands.js";
import type { SessionLink } from "./connection.js";
import { optionalRecord, optionalString, optionalStringOrNumber } from "./json-message.js";
import {
  createTelnyxG722State,
  decodeTelnyxInboundPayload,
  defaultTelnyxContextId,
  encodeTelnyxOutboundPayload,
  negotiateTelnyxInboundPassthrough,
  splitTelnyxEncodedFrames,
  telnyxWireEncoding,
  validateTelnyxStart,
  wireSampleRateForCodec,
  type TelnyxCodec,
  type TelnyxG722State,
  type TelnyxStartPayload,
} from "./telnyx-codec.js";
import {
  TelephonyProtocol,
  type JsonRecord,
  type TelephonyProtocolOptions,
} from "./telephony-protocol.js";
import { gapValue, optionalPositiveIntegerString } from "./transport-helpers.js";
import { wireCarrierControl } from "./wire-carrier-control.js";

export interface TelnyxControlOptions {
  readonly callControlCredentials?: TelnyxRestCredentials;
  readonly callControlFetch?: FetchLike;
  readonly callControlWebhookUrl?: string;
  readonly transferRingSeconds?: number;
  readonly transferAudioUrl?: string;
  readonly warmTransferSummarizer?: WarmTransferSummarizer;
  readonly rescue?: RescueOptions;
}

export interface TelnyxProtocolOptions extends TelephonyProtocolOptions<TelnyxStartPayload>, TelnyxControlOptions {
  readonly bidirectionalCodec?: TelnyxCodec;
  readonly maxInboundReorderFrames?: number;
}

interface InboundFrame {
  readonly timestamp: unknown;
  readonly audio: Int16Array | Uint8Array;
}

const DEFAULT_MAX_INBOUND_REORDER_FRAMES = 4;

export class TelnyxProtocol extends TelephonyProtocol<TelnyxStartPayload> {
  private streamId = "";
  private callControlId = "";
  private inboundCodec: TelnyxCodec = "PCMU";
  private outboundCodec: TelnyxCodec;
  private inboundG722 = createTelnyxG722State("PCMU");
  private outboundG722: TelnyxG722State;
  private passthrough = false;
  private nextChunk = 1;
  private readonly reorderBuffer = new Map<number, InboundFrame>();

  constructor(protected override readonly options: TelnyxProtocolOptions) {
    super({ label: "telnyx", name: "Telnyx", stream: "Telnyx Media Streaming" }, options);
    this.outboundCodec = options.bidirectionalCodec ?? "PCMU";
    this.outboundG722 = createTelnyxG722State(this.outboundCodec);
  }

  protected get outboundSampleRateHz(): number {
    return wireSampleRateForCodec(this.outboundCodec);
  }

  protected override onWire({ session, disposers }: SessionLink): void {
    wireCarrierControl(session, disposers, {
      carrier: "telnyx",
      getCallControlId: () => this.callControlId || undefined,
      credentials: this.options.callControlCredentials,
      fetchImpl: this.options.callControlFetch,
      webhookUrl: this.options.callControlWebhookUrl,
      transferRingSeconds: this.options.transferRingSeconds,
      transferAudioUrl: this.options.transferAudioUrl,
      warmSummarizer: this.options.warmTransferSummarizer,
      rescue: this.options.rescue,
      whenHeard: () => this.whenHeard(),
    });
  }

  protected override onSequence(message: JsonRecord): void {
    this.trackSequence(message.sequence_number, "Telnyx sequence_number", true);
  }

  protected onStart(message: JsonRecord): void {
    const start = parseTelnyxStart(optionalRecord(message.start, "Telnyx start") ?? {});
    const { codec } = validateTelnyxStart(start);
    const streamId = optionalString(message.stream_id, "Telnyx stream_id") ?? start.stream_id;
    if (!streamId) throw new Error("Telnyx start event is missing stream_id");
    this.streamId = streamId;
    this.callControlId = start.call_control_id?.trim() ?? "";
    this.contextId = (this.options.contextId ?? defaultTelnyxContextId)({ ...start, stream_id: streamId });
    this.inboundCodec = codec;
    this.inboundG722 = createTelnyxG722State(codec);
    if (!this.options.bidirectionalCodec) {
      this.outboundCodec = codec;
      this.outboundG722 = createTelnyxG722State(codec);
    }
    this.passthrough = negotiateTelnyxInboundPassthrough(
      this.session,
      codec,
      this.outboundCodec,
      this.options.backgroundAudio !== undefined,
    );
    this.nextChunk = 1;
    this.reorderBuffer.clear();
  }

  protected onMedia(payload: Uint8Array, media: JsonRecord): void {
    const audio = this.passthrough ? payload : decodeTelnyxInboundPayload(payload, this.inboundCodec, this.inboundG722);
    const frame: InboundFrame = { timestamp: media.timestamp, audio };
    const chunk = optionalPositiveIntegerString(optionalString(media.chunk, "Telnyx media.chunk"), "Telnyx media.chunk");
    if (chunk === undefined) {
      this.emitFrame(frame);
      return;
    }
    if (chunk < this.nextChunk || this.reorderBuffer.has(chunk)) {
      this.metric("telnyx.media_chunk_duplicate", JSON.stringify({ expected: this.nextChunk, received: chunk }));
      return;
    }
    this.reorderBuffer.set(chunk, frame);
    this.drainReorderBuffer(this.options.maxInboundReorderFrames ?? DEFAULT_MAX_INBOUND_REORDER_FRAMES);
  }

  protected override flushInbound(): void {
    this.drainReorderBuffer(0, Route.Critical);
  }

  protected encodeOutbound(audio: Uint8Array, sampleRateHz: number, encoding: AudioEncoding): Uint8Array[] {
    const wireRateHz = this.outboundSampleRateHz;
    const encoded = encoding === "pcm_s16le"
      ? encodeTelnyxOutboundPayload(
          resamplePcm16Streaming(this.resamplers, pcm16BytesToSamples(audio), sampleRateHz, wireRateHz),
          this.outboundCodec,
          this.outboundG722,
        )
      : audio;
    return splitTelnyxEncodedFrames(encoded, this.outboundCodec, wireRateHz, this.options.outboundFrameDurationMs);
  }

  protected mediaMessage(payload: string): unknown {
    return { event: "media", media: { payload } };
  }

  protected override markMessage(name: string): unknown {
    return { event: "mark", mark: { name } };
  }

  protected override clearMessage(): unknown {
    return { event: "clear" };
  }

  protected errorPayload(message: string): unknown {
    return {
      event: "error",
      stream_id: this.streamId || undefined,
      payload: { code: 100003, title: "syrinx_transport_error", detail: message },
    };
  }

  private drainReorderBuffer(maxHeldFrames: number, gapRoute: Route = Route.Background): void {
    while (this.reorderBuffer.size > 0) {
      const next = this.reorderBuffer.get(this.nextChunk);
      if (next) {
        this.reorderBuffer.delete(this.nextChunk);
        this.nextChunk += 1;
        this.emitFrame(next);
        continue;
      }
      if (this.reorderBuffer.size <= maxHeldFrames) return;
      const lowest = Math.min(...this.reorderBuffer.keys());
      this.metric("telnyx.media_chunk_gap", gapValue(this.nextChunk, lowest), this.contextId, gapRoute);
      this.nextChunk = lowest;
    }
  }

  private emitFrame({ audio, timestamp }: InboundFrame): void {
    const wireRateHz = wireSampleRateForCodec(this.inboundCodec);
    this.trackTimestamp(timestamp, audio.length, wireRateHz);
    if (audio instanceof Uint8Array) {
      this.pushAudio(audio, wireRateHz, telnyxWireEncoding(this.inboundCodec));
      return;
    }
    const { engineSampleRateHz } = this.options;
    const resampled = resamplePcm16Streaming(this.resamplers, audio, wireRateHz, engineSampleRateHz);
    this.pushAudio(pcm16SamplesToBytes(resampled), engineSampleRateHz);
  }
}

function parseTelnyxStart(start: JsonRecord): TelnyxStartPayload {
  const format = optionalRecord(start.media_format, "Telnyx start.media_format");
  return {
    stream_id: optionalString(start.stream_id, "Telnyx start.stream_id"),
    call_control_id: optionalString(start.call_control_id, "Telnyx start.call_control_id"),
    call_session_id: optionalString(start.call_session_id, "Telnyx start.call_session_id"),
    media_format: format && {
      encoding: optionalString(format.encoding, "Telnyx start.media_format.encoding"),
      sample_rate: optionalStringOrNumber(format.sample_rate, "Telnyx start.media_format.sample_rate"),
      channels: optionalStringOrNumber(format.channels, "Telnyx start.media_format.channels"),
    },
  };
}
