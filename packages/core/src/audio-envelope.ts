import type { AudioEncoding } from "./media-plane.js";
import type { AudioFormat } from "./packets.js";

export const SYRINX_AUDIO_ENVELOPE_NAME = "syrinx.audio.v2" as const;
export const SYRINX_AUDIO_ENVELOPE_HEADER_BYTES = 16;
export const SYRINX_AUDIO_ENVELOPE_MAGIC = new Uint8Array([0x53, 0x58, 0x41, 0x32]);

const MAGIC_U32LE = 0x32415853;
const MAX_U16 = 0xffff;
const MAX_U32 = 0xffff_ffff;
const MUSIC_FLAG = 0b1_0000;
const RESERVED_FLAGS = 0b1110_0000;
const CUSTOM_RATE_CODE = 255;
const ENCODINGS: readonly AudioEncoding[] = ["pcm_s16le", "opus", "mulaw", "alaw", "g722"];
const ENCODING_CODES: Readonly<Record<AudioEncoding, number>> = { pcm_s16le: 0, opus: 1, mulaw: 2, alaw: 3, g722: 4 };
const SAMPLE_RATES: readonly number[] = [8_000, 16_000, 24_000, 48_000];
const RATES_OFF_THE_100_HZ_GRID: ReadonlyMap<number, number> = new Map([
  [110, 11_025],
  [221, 22_050],
]);
const DEFAULT_TURN_EPOCH_CAPACITY = 256;

export type AudioMode = "speech" | "music";

export interface SyrinxAudioEnvelopeHeader {
  readonly sampleRateHz: number;
  readonly encoding?: AudioEncoding;
  readonly channels?: 1;
  readonly audioMode?: AudioMode;
  readonly sequence?: number;
  readonly turnEpoch?: number;
  readonly durationMs?: number;
}

export interface SyrinxAudioEnvelope {
  readonly header: Required<SyrinxAudioEnvelopeHeader>;
  readonly audio: Uint8Array;
}

export interface SyrinxAudioEnvelopeView {
  audio: Uint8Array;
  sampleRateHz: number;
  encoding: AudioEncoding;
  channels: 1;
  audioMode: AudioMode;
  sequence: number;
  turnEpoch: number;
  durationMs: number;
}

export class TurnEpochMap {
  private readonly contextByEpoch = new Map<number, string>();
  private readonly epochByContext = new Map<string, number>();
  private readonly firstEpoch: number;
  private nextEpoch: number;
  private latestEpoch = 0;
  private latestContextId = "";

  constructor(
    allocator: "server" | "client" = "server",
    private readonly capacity = DEFAULT_TURN_EPOCH_CAPACITY,
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("TurnEpochMap capacity must be >= 1");
    this.firstEpoch = allocator === "server" ? 1 : 2;
    this.nextEpoch = this.firstEpoch;
  }

  has(contextId: string): boolean {
    return contextId === "" || contextId === this.latestContextId || this.epochByContext.has(contextId);
  }

  epochFor(contextId: string): number {
    if (contextId === "") return 0;
    if (contextId === this.latestContextId) return this.latestEpoch;
    const known = this.epochByContext.get(contextId);
    if (known !== undefined) {
      this.markLatest(known, contextId);
      return known;
    }
    while (this.contextByEpoch.has(this.nextEpoch)) this.nextEpoch += 2;
    const epoch = this.nextEpoch;
    this.register(epoch, contextId);
    this.nextEpoch += 2;
    return epoch;
  }

  contextIdFor(epoch: number): string | undefined {
    if (epoch === 0) return undefined;
    if (epoch === this.latestEpoch) return this.latestContextId;
    const contextId = this.contextByEpoch.get(epoch);
    if (contextId !== undefined) this.markLatest(epoch, contextId);
    return contextId;
  }

  register(epoch: number, contextId: string): void {
    if (!isUint32(epoch) || epoch === 0) throw new Error("turnEpoch must be an integer from 1 to 4294967295");
    if (contextId === "") throw new Error("turnEpoch needs a non-empty context id");
    const replaced = this.contextByEpoch.get(epoch);
    if (replaced !== undefined && replaced !== contextId) this.forgetContext(replaced, epoch);
    this.epochByContext.set(contextId, epoch);
    this.markLatest(epoch, contextId);
    if (this.contextByEpoch.size <= this.capacity) return;
    for (const [oldestEpoch, oldestContextId] of this.contextByEpoch) {
      this.contextByEpoch.delete(oldestEpoch);
      this.forgetContext(oldestContextId, oldestEpoch);
      return;
    }
  }

  clear(): void {
    this.contextByEpoch.clear();
    this.epochByContext.clear();
    this.nextEpoch = this.firstEpoch;
    this.latestEpoch = 0;
    this.latestContextId = "";
  }

  private markLatest(epoch: number, contextId: string): void {
    this.contextByEpoch.delete(epoch);
    this.contextByEpoch.set(epoch, contextId);
    this.latestEpoch = epoch;
    this.latestContextId = contextId;
  }

  private forgetContext(contextId: string, epoch: number): void {
    if (this.epochByContext.get(contextId) === epoch) this.epochByContext.delete(contextId);
  }
}

export function assertAudioFormat(format: AudioFormat): void {
  if (!ENCODINGS.includes(format.encoding)) throw new Error(`Unsupported audio encoding: ${String(format.encoding)}`);
  if (format.channels !== 1) throw new Error("audio must be mono");
  assertSampleRate(format.sampleRateHz);
}

export function assertAudioPayload(format: Pick<AudioFormat, "encoding">, audio: Uint8Array): void {
  assertPayloadLength(format.encoding, audio.byteLength);
}

export function encodeSyrinxAudioEnvelope(header: SyrinxAudioEnvelopeHeader, audio: Uint8Array): Uint8Array {
  const out = new Uint8Array(SYRINX_AUDIO_ENVELOPE_HEADER_BYTES + audio.byteLength);
  return encodeSyrinxAudioEnvelopeInto(out, viewOf(out), header, audio);
}

export function encodeSyrinxAudioEnvelopeInto(
  out: Uint8Array,
  outView: DataView,
  header: SyrinxAudioEnvelopeHeader,
  audio: Uint8Array,
): Uint8Array {
  const total = SYRINX_AUDIO_ENVELOPE_HEADER_BYTES + audio.byteLength;
  assertRoomFor(out, total);
  writeHeader(outView, header, audio.byteLength);
  out.set(audio, SYRINX_AUDIO_ENVELOPE_HEADER_BYTES);
  return out.byteLength === total ? out : out.subarray(0, total);
}

export function stampSyrinxAudioHeader(
  bufWith16BHeadroom: Uint8Array,
  payloadByteLength: number,
  header: SyrinxAudioEnvelopeHeader,
): Uint8Array {
  const total = SYRINX_AUDIO_ENVELOPE_HEADER_BYTES + payloadByteLength;
  assertRoomFor(bufWith16BHeadroom, total);
  writeHeader(viewOf(bufWith16BHeadroom), header, payloadByteLength);
  return bufWith16BHeadroom.byteLength === total ? bufWith16BHeadroom : bufWith16BHeadroom.subarray(0, total);
}

export function hasSyrinxAudioEnvelope(data: Uint8Array): boolean {
  return data[0] === 0x53 && data[1] === 0x58 && data[2] === 0x41 && data[3] === 0x32;
}

export function createSyrinxAudioEnvelopeView(): SyrinxAudioEnvelopeView {
  return {
    audio: new Uint8Array(0),
    sampleRateHz: 0,
    encoding: "pcm_s16le",
    channels: 1,
    audioMode: "speech",
    sequence: 0,
    turnEpoch: 0,
    durationMs: 0,
  };
}

export function decodeSyrinxAudioEnvelope(data: Uint8Array): SyrinxAudioEnvelope {
  const { audio, ...header } = decodeSyrinxAudioEnvelopeInto(data, viewOf(data), createSyrinxAudioEnvelopeView());
  return { header, audio };
}

export function decodeSyrinxAudioEnvelopeInto(
  data: Uint8Array,
  view: DataView,
  dst: SyrinxAudioEnvelopeView,
): SyrinxAudioEnvelopeView {
  if (data.byteLength < SYRINX_AUDIO_ENVELOPE_HEADER_BYTES) {
    throw new Error(`Syrinx binary audio envelope ${hasSyrinxAudioEnvelope(data) ? "is truncated" : "magic is missing"}`);
  }
  if (view.getUint32(0, true) !== MAGIC_U32LE) throw new Error("Syrinx binary audio envelope magic is missing");

  const format = view.getUint32(4, true);
  const flags = format & 0xff;
  if ((flags & RESERVED_FLAGS) !== 0) throw new Error("Syrinx binary audio envelope sets reserved flags");
  if ((flags & 1) !== 0) throw new Error("audio must be mono");
  const encoding = ENCODINGS[(flags >> 1) & 0b111];
  if (encoding === undefined) {
    throw new Error(`Unsupported Syrinx binary audio encoding code: ${String((flags >> 1) & 0b111)}`);
  }

  const rateCode = (format >>> 8) & 0xff;
  const rateOrDuration = format >>> 16;
  const isCustomRate = rateCode === CUSTOM_RATE_CODE;
  const sampleRateHz = isCustomRate ? rateFromHundreds(rateOrDuration) : SAMPLE_RATES[rateCode];
  if (sampleRateHz === undefined) {
    throw new Error(`Unsupported Syrinx binary audio sampleRateHz code: ${String(rateCode)}`);
  }
  assertSampleRate(sampleRateHz);

  const payloadByteLength = data.byteLength - SYRINX_AUDIO_ENVELOPE_HEADER_BYTES;
  assertPayloadLength(encoding, payloadByteLength);
  const measuredMs = payloadDurationMs(encoding, payloadByteLength, sampleRateHz);
  const statedMs = isCustomRate ? 0 : rateOrDuration;
  assertDurationMatches(encoding, statedMs, measuredMs);

  dst.audio = new Uint8Array(data.buffer, data.byteOffset + SYRINX_AUDIO_ENVELOPE_HEADER_BYTES, payloadByteLength);
  dst.sampleRateHz = sampleRateHz;
  dst.encoding = encoding;
  dst.channels = 1;
  dst.audioMode = (flags & MUSIC_FLAG) === 0 ? "speech" : "music";
  dst.sequence = view.getUint32(8, true);
  dst.turnEpoch = view.getUint32(12, true);
  dst.durationMs = statedMs === 0 ? measuredMs : statedMs;
  return dst;
}

function writeHeader(view: DataView, header: SyrinxAudioEnvelopeHeader, payloadByteLength: number): void {
  const { sampleRateHz, encoding = "pcm_s16le", sequence = 0, turnEpoch = 0 } = header;
  const encodingCode = ENCODING_CODES[encoding];
  if (encodingCode === undefined) throw new Error(`Unsupported Syrinx binary audio encoding: ${String(encoding)}`);
  if (header.channels !== undefined && header.channels !== 1) throw new Error("audio must be mono");
  assertSampleRate(sampleRateHz);
  assertPayloadLength(encoding, payloadByteLength);
  if (!isUint32(sequence)) throw new Error("Syrinx binary audio envelope sequence must be a uint32");
  if (!isUint32(turnEpoch)) throw new Error("Syrinx binary audio envelope turnEpoch must be a uint32");

  const measuredMs = payloadDurationMs(encoding, payloadByteLength, sampleRateHz);
  let durationMs = measuredMs <= MAX_U16 ? measuredMs : 0;
  if (header.durationMs !== undefined) {
    durationMs = header.durationMs;
    if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > MAX_U16) {
      throw new Error("Syrinx binary audio envelope durationMs must be an integer from 0 to 65535");
    }
    assertDurationMatches(encoding, durationMs, measuredMs);
  }

  const rateCode = rateCodeFor(sampleRateHz);
  const flags = (encodingCode << 1) | (header.audioMode === "music" ? MUSIC_FLAG : 0);
  const rateOrDuration = rateCode === CUSTOM_RATE_CODE ? hundredsFromRate(sampleRateHz) : durationMs;
  view.setUint32(0, MAGIC_U32LE, true);
  view.setUint32(4, flags | (rateCode << 8) | (rateOrDuration << 16), true);
  view.setUint32(8, sequence, true);
  view.setUint32(12, turnEpoch, true);
}

function rateCodeFor(sampleRateHz: number): number {
  switch (sampleRateHz) {
    case 8_000:
      return 0;
    case 16_000:
      return 1;
    case 24_000:
      return 2;
    case 48_000:
      return 3;
    default:
      return CUSTOM_RATE_CODE;
  }
}

function hundredsFromRate(sampleRateHz: number): number {
  const hundreds = Math.round(sampleRateHz / 100);
  if (hundreds > MAX_U16 || rateFromHundreds(hundreds) !== sampleRateHz) {
    throw new Error(`Syrinx binary audio envelope cannot carry sampleRateHz ${String(sampleRateHz)} exactly`);
  }
  return hundreds;
}

function rateFromHundreds(hundreds: number): number {
  return RATES_OFF_THE_100_HZ_GRID.get(hundreds) ?? hundreds * 100;
}

export function audioBytesPerSample(encoding: AudioEncoding): number {
  return encoding === "pcm_s16le" ? 2 : 1;
}

function payloadDurationMs(encoding: AudioEncoding, byteLength: number, sampleRateHz: number): number {
  if (encoding === "pcm_s16le") return Math.round((byteLength * 500) / sampleRateHz);
  if (encoding === "mulaw" || encoding === "alaw") return Math.round((byteLength * 1000) / sampleRateHz);
  return 0;
}

function assertDurationMatches(encoding: AudioEncoding, statedMs: number, measuredMs: number): void {
  if (statedMs === 0 || encoding === "opus" || encoding === "g722") return;
  if (Math.abs(statedMs - measuredMs) > 1) {
    throw new Error("Syrinx binary audio envelope durationMs does not match payload and sampleRateHz");
  }
}

function assertSampleRate(sampleRateHz: number): void {
  if (!Number.isInteger(sampleRateHz) || sampleRateHz <= 0) {
    throw new Error("sampleRateHz must be a positive integer");
  }
}

function assertPayloadLength(encoding: AudioEncoding, byteLength: number): void {
  if (encoding === "pcm_s16le") {
    if (byteLength % 2 !== 0) throw new Error("PCM16 payload must contain an even number of bytes");
    return;
  }
  if (byteLength === 0) throw new Error(`${encoding} payload must not be empty`);
}

function assertRoomFor(buffer: Uint8Array, byteLength: number): void {
  if (buffer.byteLength < byteLength) {
    throw new Error(`Syrinx binary audio envelope needs ${String(byteLength)} bytes, got ${String(buffer.byteLength)}`);
  }
}

function isUint32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_U32;
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
