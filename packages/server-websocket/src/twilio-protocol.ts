import type { AudioEncoding, AudioFormat } from "@kuralle-syrinx/core";
import { streamingResampler } from "@kuralle-syrinx/core/audio";
import type { FetchLike, RescueOptions, TwilioRestCredentials, WarmTransferSummarizer } from "./carrier-commands.js";
import type { SessionLink } from "./connection.js";
import { optionalRecord, optionalString, optionalStringOrNumber } from "./json-message.js";
import {
  TelephonyProtocol,
  type JsonRecord,
  type TelephonyProtocolOptions,
} from "./telephony-protocol.js";
import {
  carrierContextId,
  gapValue,
  numberFromString,
  optionalPositiveIntegerString,
  samplesPerFrame,
  splitFrames,
} from "./transport-helpers.js";
import type { TransferDeskLink } from "./transfer-desk.js";
import { wireCarrierControl } from "./wire-carrier-control.js";

export interface TwilioStartPayload {
  readonly streamSid?: string;
  readonly callSid?: string;
  readonly mediaFormat?: {
    readonly encoding?: string;
    readonly sampleRate?: number | string;
    readonly channels?: number | string;
  };
}

export interface TwilioControlOptions {
  readonly restCredentials?: TwilioRestCredentials;
  readonly restFetch?: FetchLike;
  readonly transferRedirectUrl?: string;
  readonly transferDesk?: TransferDeskLink;
  readonly warmTransferSummarizer?: WarmTransferSummarizer;
  readonly rescue?: RescueOptions;
}

export interface TwilioProtocolOptions extends TelephonyProtocolOptions<TwilioStartPayload>, TwilioControlOptions {
  readonly twilioSampleRateHz?: number;
}

const MULAW_ENCODINGS = new Set([
  "audio/x-mulaw",
  "audio/mulaw",
  "mulaw",
  "mu-law",
  "ulaw",
  "pcmu",
  "g711_ulaw",
]);

export class TwilioProtocol extends TelephonyProtocol<TwilioStartPayload> {
  protected readonly outboundSampleRateHz: number;
  private streamSid = "";
  private callSid = "";
  private lastChunk: number | null = null;
  private passthrough = false;

  constructor(protected override readonly options: TwilioProtocolOptions) {
    super({ label: "twilio", name: "Twilio", stream: "Twilio Media Streams" }, options);
    this.outboundSampleRateHz = options.twilioSampleRateHz ?? 8_000;
  }

  protected override onWire({ session, disposers }: SessionLink): void {
    const format: AudioFormat = { encoding: "mulaw", sampleRateHz: this.outboundSampleRateHz, channels: 1 };
    this.passthrough = session.negotiateMediaRoute({
      input: format,
      output: format,
      mixesOutbound: this.options.backgroundAudio !== undefined,
    }).inboundPassthrough;
    wireCarrierControl(session, disposers, {
      carrier: "twilio",
      getCallSid: () => this.callSid || undefined,
      credentials: this.options.restCredentials,
      fetchImpl: this.options.restFetch,
      redirectUrl: this.options.transferRedirectUrl,
      transferDesk: this.options.transferDesk,
      warmSummarizer: this.options.warmTransferSummarizer,
      rescue: this.options.rescue,
      whenHeard: () => this.whenHeard(),
    });
  }

  protected override onSequence(message: JsonRecord): void {
    this.trackSequence(message.sequenceNumber, "Twilio sequenceNumber", false);
  }

  protected onStart(message: JsonRecord): void {
    const start = parseTwilioStart(optionalRecord(message.start, "Twilio start") ?? {});
    validateTwilioStart(start, this.outboundSampleRateHz);
    const streamSid = start.streamSid ?? optionalString(message.streamSid, "Twilio streamSid");
    if (!streamSid) throw new Error("Twilio start event is missing streamSid");
    this.streamSid = streamSid;
    this.callSid = start.callSid?.trim() ?? "";
    this.contextId = this.options.contextId?.(start) ?? carrierContextId("twilio", [start.callSid, streamSid]);
  }

  protected onMedia(mulaw: Uint8Array, media: JsonRecord): void {
    const wireRateHz = this.outboundSampleRateHz;
    this.trackChunk(media.chunk);
    this.trackTimestamp(media.timestamp, mulaw.length, wireRateHz);
    if (this.passthrough) {
      this.pushAudio(mulaw, wireRateHz, "mulaw");
      return;
    }
    const { engineSampleRateHz } = this.options;
    this.pushAudio(
      streamingResampler(this.resamplers, wireRateHz, engineSampleRateHz).fromMuLaw(mulaw),
      engineSampleRateHz,
    );
  }

  protected encodeOutbound(audio: Uint8Array, sampleRateHz: number, encoding: AudioEncoding): Uint8Array[] {
    const mulaw = encoding === "mulaw"
      ? audio
      : streamingResampler(this.resamplers, sampleRateHz, this.outboundSampleRateHz).toMuLaw(audio);
    return splitFrames(mulaw, samplesPerFrame(this.outboundSampleRateHz, this.options.outboundFrameDurationMs));
  }

  protected mediaMessage(payload: string): unknown {
    return { event: "media", streamSid: this.streamSid, media: { payload } };
  }

  protected override markMessage(name: string): unknown {
    return { event: "mark", streamSid: this.streamSid, mark: { name } };
  }

  protected override clearMessage(): unknown {
    return { event: "clear", streamSid: this.streamSid };
  }

  protected errorPayload(message: string): unknown {
    return {
      event: "syrinx_error",
      streamSid: this.streamSid || undefined,
      error: { component: "transport", category: "invalid_input", message },
    };
  }

  private trackChunk(value: unknown): void {
    const chunk = optionalPositiveIntegerString(optionalString(value, "Twilio media.chunk"), "Twilio media.chunk");
    if (chunk === undefined) return;
    const previous = this.lastChunk;
    if (previous !== null && chunk <= previous) {
      throw new Error(`Twilio media.chunk must increase monotonically: ${String(previous)} -> ${String(chunk)}`);
    }
    if (previous !== null && chunk > previous + 1) {
      this.metric("twilio.media_chunk_gap", gapValue(previous + 1, chunk));
    }
    this.lastChunk = chunk;
  }
}

function parseTwilioStart(start: JsonRecord): TwilioStartPayload {
  const format = optionalRecord(start.mediaFormat, "Twilio start.mediaFormat");
  return {
    streamSid: optionalString(start.streamSid, "Twilio start.streamSid"),
    callSid: optionalString(start.callSid, "Twilio start.callSid"),
    mediaFormat: format && {
      encoding: optionalString(format.encoding, "Twilio start.mediaFormat.encoding"),
      sampleRate: optionalStringOrNumber(format.sampleRate, "Twilio start.mediaFormat.sampleRate"),
      channels: optionalStringOrNumber(format.channels, "Twilio start.mediaFormat.channels"),
    },
  };
}

function validateTwilioStart({ mediaFormat }: TwilioStartPayload, expectedSampleRateHz: number): void {
  if (!mediaFormat) throw new Error("Twilio start event is missing mediaFormat");
  const { encoding, sampleRate, channels } = mediaFormat;
  if (!MULAW_ENCODINGS.has(encoding?.trim().toLowerCase() ?? "")) {
    throw new Error(`Unsupported Twilio media encoding: ${encoding ?? "unknown"}`);
  }
  if (numberFromString(sampleRate) !== expectedSampleRateHz) {
    throw new Error(`Unsupported Twilio sample rate: ${String(sampleRate)}`);
  }
  if (numberFromString(channels) !== 1) throw new Error(`Unsupported Twilio channel count: ${String(channels)}`);
}
