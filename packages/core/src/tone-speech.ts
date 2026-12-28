import { pcm16BytesToSamples, pcm16SamplesToBytes } from "./audio/pcm.js";
import * as make from "./packet-factories.js";
import type { PluginConfig, VoicePlugin } from "./plugin-contract.js";
import { Route, type PipelineBus } from "./pipeline-bus.js";
import type { SpeechToTextAudioPacket, SttResultPacket } from "./packets.js";
import { appendVoiceText } from "./voice-text.js";

const SYMBOL_MS = 20;
const GUARD_MS = 2;
const LOUDNESS = 7000;
const LISTENING_RATE_HZ = 8000;

const DATA_TONES = 16;
const OPENING_TONE = 16;
const CLOSING_TONE = 17;
const TONES_HZ = [
  ...Array.from({ length: DATA_TONES }, (_, tone) => 750 + tone * 125),
  500,
  2875,
];

const MAX_PHRASE_BYTES = 96;
const LENGTH_SYMBOLS = 2;
const CHECKSUM_SYMBOLS = 4;
const CLOSING_SILENCE_SYMBOLS = 1;

const TONE_PURITY = 0.3;
const SEARCH_STEP = 1 / 4;
const TIMING_STEP = 1 / 16;
const TIMING_BEFORE = 1 / 4;
const TIMING_AFTER = 1 / 2;

export function speakTones(text: string, sampleRateHz: number): Int16Array {
  const symbolSamples = samplesPerSymbol(sampleRateHz);
  const symbols = phrasesOf(text).flatMap(symbolsOf);
  const pcm = new Int16Array(symbols.length && Math.round((symbols.length + CLOSING_SILENCE_SYMBOLS) * symbolSamples));
  let at = 0;
  let phase = 0;
  symbols.forEach((tone, index) => {
    const end = Math.round((index + 1) * symbolSamples);
    const step = (2 * Math.PI * TONES_HZ[tone]!) / sampleRateHz;
    for (; at < end; at += 1) {
      pcm[at] = Math.round(LOUDNESS * Math.sin(phase));
      phase += step;
    }
    phase %= 2 * Math.PI;
  });
  return pcm;
}

export class ToneListener {
  private readonly samplesPerAverage: number;
  private readonly symbolSamples: number;
  private readonly guardSamples: number;
  private readonly resonance: readonly number[];
  private samples = new Float64Array(0);
  private partialSum = 0;
  private partialCount = 0;
  private position: number;
  private phrase: number[] | null = null;

  constructor(sampleRateHz: number) {
    const symbolSamples = samplesPerSymbol(sampleRateHz);
    this.samplesPerAverage = Math.floor(sampleRateHz / LISTENING_RATE_HZ);
    const listeningRateHz = sampleRateHz / this.samplesPerAverage;
    this.symbolSamples = symbolSamples / this.samplesPerAverage;
    this.guardSamples = (this.symbolSamples * GUARD_MS) / SYMBOL_MS;
    this.resonance = TONES_HZ.map((hz) => 2 * Math.cos((2 * Math.PI * hz) / listeningRateHz));
    this.position = this.symbolSamples;
  }

  get isHearing(): boolean {
    return this.phrase !== null;
  }

  push(pcm: Int16Array): string {
    this.remember(pcm);
    let heard = "";
    for (;;) {
      const words = this.phrase ? this.readSymbol(this.phrase) : this.seekPhrase();
      if (words === null) break;
      heard += words;
    }
    this.forgetOldSound();
    return heard;
  }

  private remember(pcm: Int16Array): void {
    const remembered = this.samples.length;
    const added = Math.floor((this.partialCount + pcm.length) / this.samplesPerAverage);
    const samples = new Float64Array(remembered + added);
    samples.set(this.samples);
    let at = remembered;
    for (let index = 0; index < pcm.length; index += 1) {
      this.partialSum += pcm[index]!;
      this.partialCount += 1;
      if (this.partialCount < this.samplesPerAverage) continue;
      samples[at] = this.partialSum / this.samplesPerAverage;
      at += 1;
      this.partialSum = 0;
      this.partialCount = 0;
    }
    this.samples = samples;
  }

  private seekPhrase(): string | null {
    const symbol = this.symbolSamples;
    if (this.position > this.samples.length) return null;
    if (this.purity(OPENING_TONE, this.position - symbol, symbol) < TONE_PURITY) {
      this.position += symbol * SEARCH_STEP;
      return "";
    }
    if (this.position + symbol * (TIMING_AFTER + 1) > this.samples.length) return null;

    let bestScore = 0;
    let bestBoundary = 0;
    for (let shift = -TIMING_BEFORE; shift <= TIMING_AFTER; shift += TIMING_STEP) {
      const boundary = this.position + shift * symbol;
      const opening = this.purity(OPENING_TONE, boundary - symbol, symbol);
      const closing = this.purity(CLOSING_TONE, boundary, symbol);
      if (Math.min(opening, closing) < TONE_PURITY || opening * closing <= bestScore) continue;
      bestScore = opening * closing;
      bestBoundary = boundary;
    }
    if (bestScore === 0) {
      this.position += symbol * SEARCH_STEP;
      return "";
    }
    this.phrase = [];
    this.position = bestBoundary + symbol;
    return "";
  }

  private readSymbol(phrase: number[]): string | null {
    const symbol = this.symbolSamples;
    if (this.position + symbol - this.guardSamples > this.samples.length) return null;
    const tone = this.clearestTone(this.position + this.guardSamples, symbol - 2 * this.guardSamples);
    if (tone === null || tone >= DATA_TONES) {
      this.phrase = null;
      this.position += symbol / 2;
      return "";
    }
    phrase.push(tone);
    this.position += symbol;
    if (phrase.length < LENGTH_SYMBOLS) return "";

    const byteLength = byteAt(phrase, 0);
    const isPossible = byteLength > 0 && byteLength <= MAX_PHRASE_BYTES;
    if (isPossible && phrase.length < LENGTH_SYMBOLS + 2 * byteLength + CHECKSUM_SYMBOLS) return "";
    this.phrase = null;
    this.position += symbol;
    return isPossible ? textOf(phrase, byteLength) : "";
  }

  private clearestTone(start: number, length: number): number | null {
    const from = Math.round(start);
    const to = Math.round(start + length);
    let loudest = 0;
    let loudestPower = 0;
    for (let tone = 0; tone < TONES_HZ.length; tone += 1) {
      const power = this.tonePower(tone, from, to);
      if (power <= loudestPower) continue;
      loudest = tone;
      loudestPower = power;
    }
    return this.shareOfSound(loudestPower, from, to) >= TONE_PURITY ? loudest : null;
  }

  private purity(tone: number, start: number, length: number): number {
    const from = Math.round(start);
    const to = Math.round(start + length);
    if (from < 0 || to > this.samples.length) return 0;
    return this.shareOfSound(this.tonePower(tone, from, to), from, to);
  }

  private tonePower(tone: number, from: number, to: number): number {
    const { samples } = this;
    const resonance = this.resonance[tone]!;
    let last = 0;
    let beforeLast = 0;
    for (let at = from; at < to; at += 1) {
      const next = samples[at]! + resonance * last - beforeLast;
      beforeLast = last;
      last = next;
    }
    return last * last + beforeLast * beforeLast - resonance * last * beforeLast;
  }

  private shareOfSound(power: number, from: number, to: number): number {
    const { samples } = this;
    let energy = 0;
    for (let at = from; at < to; at += 1) energy += samples[at]! * samples[at]!;
    return energy === 0 ? 0 : (2 * power) / (energy * (to - from));
  }

  private forgetOldSound(): void {
    const stillNeededFrom = Math.floor(this.position - this.symbolSamples * (1 + TIMING_BEFORE)) - 1;
    const forgotten = Math.min(this.samples.length, Math.max(0, stillNeededFrom));
    this.samples = this.samples.slice(forgotten);
    this.position -= forgotten;
  }
}

const DEFAULT_SAMPLE_RATE_HZ = 16_000;
const DELIVERED_AUDIO_MS = 200;
const DELIVERY_INTERVAL_MS = 20;

interface QueuedSpeech {
  readonly contextId: string;
  readonly audio: Uint8Array | null;
}

export class ToneTts implements VoicePlugin {
  private bus: PipelineBus | null = null;
  private disposers: Array<() => void> = [];
  private sampleRateHz = DEFAULT_SAMPLE_RATE_HZ;
  private queue: QueuedSpeech[] = [];
  private nextDelivery: ReturnType<typeof setTimeout> | null = null;
  private reply = { contextId: "", text: "" };
  private interruptedContextId: string | null = null;

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.bus = bus;
    this.sampleRateHz = numberConfig(config, "sample_rate", DEFAULT_SAMPLE_RATE_HZ);
    samplesPerSymbol(this.sampleRateHz);
    this.disposers = [
      bus.on("tts.text", ({ contextId, text }) => this.speak(contextId, text)),
      bus.on("tts.done", ({ contextId }) => this.enqueue({ contextId, audio: null })),
      bus.on("interrupt.tts", ({ contextId }) => {
        this.interruptedContextId = contextId;
        this.stopSpeaking();
      }),
      bus.on("eos.turn_complete", () => {
        this.interruptedContextId = null;
      }),
    ];
  }

  async close(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.stopSpeaking();
    this.bus = null;
  }

  private speak(contextId: string, text: string): void {
    const spoken = this.reply.contextId === contextId ? this.reply.text : "";
    const reply = appendVoiceText(spoken, text);
    this.reply = { contextId, text: reply };
    const audio = pcm16SamplesToBytes(speakTones(reply.slice(spoken.length), this.sampleRateHz));
    const chunkBytes = 2 * Math.round((this.sampleRateHz * DELIVERED_AUDIO_MS) / 1000);
    for (let start = 0; start < audio.byteLength; start += chunkBytes) {
      this.enqueue({ contextId, audio: audio.subarray(start, start + chunkBytes) });
    }
  }

  private enqueue(speech: QueuedSpeech): void {
    if (speech.contextId === this.interruptedContextId) return;
    this.queue.push(speech);
    if (this.nextDelivery === null) this.deliver();
  }

  private deliver(): void {
    this.nextDelivery = null;
    const speech = this.queue.shift();
    if (!speech || !this.bus) return;
    const { contextId, audio } = speech;
    const timestampMs = Date.now();
    if (audio === null) {
      this.bus.push(Route.Main, { kind: "tts.end", contextId, timestampMs });
      this.deliver();
      return;
    }
    this.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId,
      timestampMs,
      audio,
      sampleRateHz: this.sampleRateHz,
    });
    this.nextDelivery = setTimeout(() => this.deliver(), DELIVERY_INTERVAL_MS);
  }

  private stopSpeaking(): void {
    this.queue = [];
    if (this.nextDelivery !== null) clearTimeout(this.nextDelivery);
    this.nextDelivery = null;
  }
}

const DEFAULT_ENDPOINTING_MS = 300;
const PAUSE_BETWEEN_WORDS_MS = 100;

export class ToneStt implements VoicePlugin {
  readonly endpointingCapability = {
    owner: "provider_stt" as const,
    disableConfig: { emit_eos_on_final: false },
  };

  private bus: PipelineBus | null = null;
  private disposers: Array<() => void> = [];
  private listener = new ToneListener(DEFAULT_SAMPLE_RATE_HZ);
  private sampleRateHz = DEFAULT_SAMPLE_RATE_HZ;
  private endpointingMs = DEFAULT_ENDPOINTING_MS;
  private endsTurns = true;
  private words = "";
  private quietMs = 0;

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.bus = bus;
    this.sampleRateHz = numberConfig(config, "sample_rate", DEFAULT_SAMPLE_RATE_HZ);
    this.endpointingMs = numberConfig(config, "endpointing", DEFAULT_ENDPOINTING_MS);
    this.endsTurns = config["emit_eos_on_final"] !== false;
    this.listener = new ToneListener(this.sampleRateHz);
    this.disposers = [
      bus.on("stt.audio", (packet) => this.hear(packet)),
      bus.on("stt.finalize", ({ contextId }) => {
        this.finish(contextId);
        this.bus?.push(Route.Main, {
          kind: "stt.finalize_status",
          contextId,
          timestampMs: Date.now(),
          status: "settled",
        });
      }),
    ];
  }

  forceFinalize(contextId: string): void {
    this.finish(contextId);
  }

  async close(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.bus = null;
  }

  private hear({ audio, contextId }: SpeechToTextAudioPacket): void {
    const pcm = pcm16BytesToSamples(audio);
    const heard = this.listener.push(pcm);
    if (heard) {
      this.words += heard;
      this.quietMs = 0;
      this.bus?.push(Route.Main, {
        kind: "stt.interim",
        contextId,
        timestampMs: Date.now(),
        text: this.words.trim(),
      });
      return;
    }
    this.quietMs = this.listener.isHearing ? 0 : this.quietMs + (pcm.length / this.sampleRateHz) * 1000;
    if (!this.words.trim()) return;
    if (this.quietMs >= PAUSE_BETWEEN_WORDS_MS && !/\s$/.test(this.words)) this.words += " ";
    if (this.quietMs >= this.endpointingMs) this.finish(contextId);
  }

  private finish(contextId: string): void {
    const text = this.words.trim();
    this.words = "";
    if (!text) return;
    const result: SttResultPacket = {
      kind: "stt.result",
      contextId,
      timestampMs: Date.now(),
      text,
      confidence: 1,
      isTurnFinal: true,
      provider: { name: "tone" },
    };
    this.bus?.push(Route.Main, result);
    if (!this.endsTurns) return;
    this.bus?.push(
      Route.Main,
      make.eosTurnComplete(contextId, Date.now(), text, [result], {
        owner: "provider_stt",
        reason: "end_of_speech",
      }),
    );
  }
}

function samplesPerSymbol(sampleRateHz: number): number {
  if (!Number.isFinite(sampleRateHz) || sampleRateHz < LISTENING_RATE_HZ) {
    throw new RangeError(`Tone speech needs a sample rate of at least ${LISTENING_RATE_HZ} Hz, got ${sampleRateHz}`);
  }
  return (sampleRateHz * SYMBOL_MS) / 1000;
}

function numberConfig(config: PluginConfig, key: string, fallback: number): number {
  const value = config[key];
  return typeof value === "number" ? value : fallback;
}

function phrasesOf(text: string): Uint8Array[] {
  const encoder = new TextEncoder();
  const phrases: Uint8Array[] = [];
  for (const word of text.match(/\s*\S+|\s+/gu) ?? []) {
    let phrase = "";
    let bytes = 0;
    for (const character of word) {
      const size = encoder.encode(character).byteLength;
      if (bytes + size > MAX_PHRASE_BYTES) {
        phrases.push(encoder.encode(phrase));
        phrase = "";
        bytes = 0;
      }
      phrase += character;
      bytes += size;
    }
    phrases.push(encoder.encode(phrase));
  }
  return phrases;
}

function symbolsOf(phrase: Uint8Array): number[] {
  const content = Uint8Array.of(phrase.byteLength, ...phrase);
  const checksum = checksumOf(content);
  const bytes = [...content, checksum >> 8, checksum & 0xff];
  return [OPENING_TONE, CLOSING_TONE, ...bytes.flatMap((byte) => [byte >> 4, byte & 0xf])];
}

function byteAt(symbols: readonly number[], index: number): number {
  return (symbols[2 * index]! << 4) | symbols[2 * index + 1]!;
}

function textOf(symbols: readonly number[], byteLength: number): string {
  const bytes = Uint8Array.from({ length: symbols.length / 2 }, (_, index) => byteAt(symbols, index));
  const contentEnd = 1 + byteLength;
  const checksum = (bytes[contentEnd]! << 8) | bytes[contentEnd + 1]!;
  if (checksumOf(bytes.subarray(0, contentEnd)) !== checksum) return "";
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(1, contentEnd));
}

function checksumOf(bytes: Uint8Array): number {
  let checksum = 0xffff;
  for (const byte of bytes) {
    checksum ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      checksum = checksum & 0x8000 ? ((checksum << 1) ^ 0x1021) & 0xffff : (checksum << 1) & 0xffff;
    }
  }
  return checksum;
}
