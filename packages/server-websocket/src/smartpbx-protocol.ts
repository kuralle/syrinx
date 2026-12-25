import type { AudioEncoding } from "@kuralle-syrinx/core";
import {
  decodeMuLawToPcm16,
  encodePcm16ToMuLaw,
  pcm16BytesToSamples,
  pcm16SamplesToBytes,
  resamplePcm16Streaming,
} from "@kuralle-syrinx/core/audio";
import { createBrowserOpusCodec, type BrowserOpusCodec } from "@kuralle-syrinx/media-wasm/opus";
import type { SessionLink } from "./connection.js";
import { optionalRecord, optionalString, optionalStringOrNumber } from "./json-message.js";
import { TelephonyProtocol, type JsonRecord, type TelephonyProtocolOptions } from "./telephony-protocol.js";
import { carrierContextId, numberFromString, samplesPerFrame, splitFrames } from "./transport-helpers.js";

export interface SmartPbxStartPayload {
  readonly callId?: string;
  readonly otherLegCallId?: string;
  readonly callerIdNumber?: string;
  readonly calleeIdNumber?: string;
  readonly accountId?: string;
  readonly mediaFormat?: {
    readonly encoding?: string;
    readonly sampleRate?: number | string;
  };
}

const CODEC_SAMPLE_RATES_HZ = { g711_ulaw: 8_000, pcm16: 24_000, opus: 48_000 } as const;
type SmartPbxCodec = keyof typeof CODEC_SAMPLE_RATES_HZ;

export class SmartPbxProtocol extends TelephonyProtocol<SmartPbxStartPayload> {
  private callId = "";
  private accountId = "";
  private codec: SmartPbxCodec = "g711_ulaw";
  private opus: BrowserOpusCodec | null = null;

  constructor(options: TelephonyProtocolOptions<SmartPbxStartPayload>) {
    super({ label: "smartpbx", name: "SmartPBX", stream: "SmartPBX AI Provider" }, options);
  }

  protected get outboundSampleRateHz(): number {
    return CODEC_SAMPLE_RATES_HZ[this.codec];
  }

  protected override onWire({ disposers }: SessionLink): void {
    disposers.push(() => {
      this.opus?.close();
      this.opus = null;
    });
  }

  protected onStart(message: JsonRecord): void {
    const start = parseSmartPbxStart(optionalRecord(message.start, "SmartPBX start") ?? {});
    const codec = validateSmartPbxStart(start);
    if (!start.callId) throw new Error("SmartPBX start event is missing callId");
    if (!start.accountId) throw new Error("SmartPBX start event is missing accountId");
    this.callId = start.callId;
    this.accountId = start.accountId;
    this.contextId = this.options.contextId?.(start) ?? carrierContextId("smartpbx", [start.callId]);
    this.codec = codec;
    this.opus?.close();
    this.opus = codec === "opus"
      ? createBrowserOpusCodec({ frameDurationMs: this.options.outboundFrameDurationMs })
      : null;
  }

  protected onMedia(wire: Uint8Array): void {
    const { engineSampleRateHz } = this.options;
    const samples = resamplePcm16Streaming(
      this.resamplers,
      this.decode(wire),
      this.outboundSampleRateHz,
      engineSampleRateHz,
    );
    this.pushAudio(pcm16SamplesToBytes(samples), engineSampleRateHz);
  }

  protected encodeOutbound(audio: Uint8Array, sampleRateHz: number, _encoding: AudioEncoding): Uint8Array[] {
    const wireRateHz = this.outboundSampleRateHz;
    const samples = resamplePcm16Streaming(this.resamplers, pcm16BytesToSamples(audio), sampleRateHz, wireRateHz);
    if (this.opus) return this.opus.encodePcm16Frame(samples);
    const frameSamples = samplesPerFrame(wireRateHz, this.options.outboundFrameDurationMs);
    return this.codec === "g711_ulaw"
      ? splitFrames(encodePcm16ToMuLaw(samples), frameSamples)
      : splitFrames(pcm16SamplesToBytes(samples), frameSamples * 2);
  }

  protected override flushEncoder(): Uint8Array[] {
    return this.opus?.encodePcm16Frame(new Int16Array(0), true) ?? [];
  }

  protected override resetEncoder(): void {
    this.opus?.reset();
  }

  protected mediaMessage(payload: string): unknown {
    return { event: "media", callId: this.callId, accountId: this.accountId, media: { payload } };
  }

  protected errorPayload(message: string): unknown {
    return {
      event: "syrinx_error",
      callId: this.callId || undefined,
      accountId: this.accountId || undefined,
      error: { component: "transport", category: "invalid_input", message },
    };
  }

  private decode(wire: Uint8Array): Int16Array {
    if (this.codec === "g711_ulaw") return decodeMuLawToPcm16(wire);
    if (this.codec === "pcm16") return pcm16BytesToSamples(wire);
    if (!this.opus) throw new Error("SmartPBX opus codec is not initialized");
    return this.opus.decodeOpusFrame(wire);
  }
}

function parseSmartPbxStart(start: JsonRecord): SmartPbxStartPayload {
  const text = (field: string): string | undefined => optionalString(start[field], `SmartPBX start.${field}`);
  const format = optionalRecord(start.mediaFormat, "SmartPBX start.mediaFormat");
  return {
    callId: text("callId"),
    otherLegCallId: text("otherLegCallId"),
    callerIdNumber: text("callerIdNumber"),
    calleeIdNumber: text("calleeIdNumber"),
    accountId: text("accountId"),
    mediaFormat: format && {
      encoding: optionalString(format.encoding, "SmartPBX start.mediaFormat.encoding"),
      sampleRate: optionalStringOrNumber(format.sampleRate, "SmartPBX start.mediaFormat.sampleRate"),
    },
  };
}

function validateSmartPbxStart({ mediaFormat }: SmartPbxStartPayload): SmartPbxCodec {
  if (!mediaFormat) throw new Error("SmartPBX start event is missing mediaFormat");
  const encoding = mediaFormat.encoding?.trim().toLowerCase();
  if (encoding !== "g711_ulaw" && encoding !== "pcm16" && encoding !== "opus") {
    throw new Error(`Unsupported SmartPBX media encoding: ${mediaFormat.encoding ?? "unknown"}`);
  }
  if (numberFromString(mediaFormat.sampleRate) !== CODEC_SAMPLE_RATES_HZ[encoding]) {
    throw new Error(`Unsupported SmartPBX ${encoding} sample rate: ${String(mediaFormat.sampleRate)}`);
  }
  return encoding;
}
