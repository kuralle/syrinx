import { pcm16BytesToSamples, pcm16SamplesToBytes } from "./audio/index.js";
import { ProviderCircuitBreaker } from "./circuit-breaker.js";
import type { FailoverCandidate } from "./failover-candidate.js";
import { SttFailoverPool, TtsFailoverPool } from "./failover-pool.js";
import { MediaPlane } from "./media-plane.js";
import * as make from "./packet-factories.js";
import {
  ErrorCategory,
  type SttErrorPacket,
  type SttResultPacket,
  type TextToSpeechAudioPacket,
  type TextToSpeechWordTimestampsPacket,
} from "./packets.js";
import { PipelineBusImpl, Route, type PipelineBus } from "./pipeline-bus.js";
import { PlayoutLedger, type HeardPrefixPrecision, type HeardPrefixVerdict } from "./playout-ledger.js";
import type { VoicePlugin } from "./plugin-contract.js";
import { DeadlineTimer, type ScheduledCallback, type Scheduler } from "./scheduler.js";
import { TurnCompletionStreamFilter } from "./turn-completion-tagger.js";
import { appendVoiceText } from "./voice-text.js";

const SAMPLE_RATE_HZ = 16_000;
const FRAME_MS = 20;
const WORD_MS = 240;
const ENDPOINT_SILENCE_MS = 400;
const STT_FINAL_MS = 60;
const LLM_FIRST_TOKEN_MS = 180;
const TTS_FIRST_BYTE_MS = 120;
const FIRST_BYTE_TIMEOUT_MS = 500;
const THINK_MS = 500;
const BARGE_IN_AFTER_MS = 1_000;
const PRIMARY_STT_FAILS_AT_FRAME = 20;
const SETTLE_MICROTASKS = 64;

const VOCABULARY = ["what", "is", "my", "balance", "i", "want", "to", "book", "a", "table", "tell", "me", "story"];
const pitchHz = (word: string): number => 300 + VOCABULARY.indexOf(word) * 100;

interface ScriptedTurn {
  readonly contextId: string;
  readonly speech: string;
  readonly llmDeltas: readonly string[];
  readonly bargeIn?: boolean;
}

const SCRIPT: readonly ScriptedTurn[] = [
  { contextId: "turn-1", speech: "what is my balance", llmDeltas: ["✓", " Your balance is", " forty two dollars."] },
  { contextId: "turn-2", speech: "i want to", llmDeltas: ["○"] },
  { contextId: "turn-3", speech: "book a table", llmDeltas: ["✓ Sure, your table", " is booked."] },
  {
    contextId: "turn-4",
    speech: "tell me a story",
    llmDeltas: ["✓ Once upon a time", " there was a small lighthouse."],
    bargeIn: true,
  },
];
const MERGED_REQUEST = "i want to book a table";
const FAILING_TTS_CONTEXT = "turn-4";

export interface NetworkImpairmentProfile {
  readonly lossRate: number;
  readonly burstLossProbability: number;
  readonly minJitterMs: number;
  readonly maxJitterMs: number;
  readonly seed: number;
}

export interface NetworkImpairmentStats {
  readonly sent: number;
  readonly delivered: number;
  readonly dropped: number;
  readonly reordered: number;
  readonly maxJitterMs: number;
}

export interface MediaEvalReport {
  readonly framesDelivered: number;
  readonly framesDropped: number;
  readonly framesReordered: number;
  readonly maxJitterMs: number;
  readonly monotonicSequenceValid: boolean;
  readonly turnCompletionHeldAndMerged: boolean;
  readonly bargeInHeardPrefixPrecision: HeardPrefixPrecision;
  readonly bargeInHeardText: string;
  readonly bargeInPlayedOutMs: number;
  readonly failoverRecoveredTurns: number;
  readonly simulatedV2vMs: number;
  readonly transcripts: readonly string[];
  readonly providerErrors: number;
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function generateSyntheticSpeechPcm16(
  durationMs: number,
  sampleRateHz: number,
  frequencyHz = 220,
  amplitude = 0.4,
): Uint8Array {
  const samples = new Int16Array(Math.round((durationMs / 1000) * sampleRateHz));
  for (let i = 0; i < samples.length; i += 1) {
    const seconds = i / sampleRateHz;
    const syllable = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4 * seconds);
    const voice = 0.8 * Math.sin(2 * Math.PI * frequencyHz * seconds) + 0.2 * Math.sin(4 * Math.PI * frequencyHz * seconds);
    samples[i] = Math.round(Math.max(-1, Math.min(1, amplitude * syllable * voice)) * 32_767);
  }
  return pcm16SamplesToBytes(samples);
}

export class NetworkImpairmentChannel<T> {
  private readonly random: () => number;
  private readonly key: string;
  private sent = 0;
  private delivered = 0;
  private dropped = 0;
  private reordered = 0;
  private maxJitterMs = 0;
  private latestDelivered = 0;
  private previousLost = false;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly profile: NetworkImpairmentProfile,
    private readonly deliver: (packet: T) => void,
    name = "channel",
  ) {
    assertProfile(profile);
    this.random = mulberry32(profile.seed);
    this.key = `media.eval.network.${name}`;
  }

  get stats(): NetworkImpairmentStats {
    const { sent, delivered, dropped, reordered, maxJitterMs } = this;
    return { sent, delivered, dropped, reordered, maxJitterMs };
  }

  send(packet: T): void {
    this.sent += 1;
    const order = this.sent;
    const lossDraw = this.random();
    const jitterDraw = this.random();
    this.previousLost = lossDraw < this.lossProbability();
    if (this.previousLost) {
      this.dropped += 1;
      return;
    }
    const { minJitterMs, maxJitterMs } = this.profile;
    const jitterMs = Math.round(minJitterMs + jitterDraw * (maxJitterMs - minJitterMs));
    this.scheduler.schedule(`${this.key}.${String(order)}`, jitterMs, () => {
      this.delivered += 1;
      this.maxJitterMs = Math.max(this.maxJitterMs, jitterMs);
      if (order < this.latestDelivered) this.reordered += 1;
      this.latestDelivered = Math.max(this.latestDelivered, order);
      this.deliver(packet);
    });
  }

  private lossProbability(): number {
    const { lossRate, burstLossProbability } = this.profile;
    if (lossRate === 0 || lossRate === 1) return lossRate;
    if (this.previousLost) return burstLossProbability;
    return Math.min(1, (lossRate * (1 - burstLossProbability)) / (1 - lossRate));
  }
}

export async function runMediaPlaneEvaluation(profile: NetworkImpairmentProfile): Promise<MediaEvalReport> {
  const evaluation = new MediaPlaneEvaluation(profile);
  try {
    return await evaluation.run();
  } finally {
    await evaluation.close();
  }
}

class VirtualClock implements Scheduler {
  private readonly tasks = new Map<string, { readonly atMs: number; readonly run: ScheduledCallback }>();
  private nowMs = 0;

  readonly now = (): number => this.nowMs;

  schedule(key: string, delayMs: number, run: ScheduledCallback): void {
    this.tasks.delete(key);
    this.tasks.set(key, { atMs: this.nowMs + Math.max(0, delayMs), run });
  }

  cancel(key: string): void {
    this.tasks.delete(key);
  }

  async runUntilIdle(): Promise<void> {
    await settleMicrotasks();
    while (this.tasks.size > 0) {
      this.nowMs = Math.min(...[...this.tasks.values()].map(({ atMs }) => atMs));
      for (const [key, task] of [...this.tasks]) {
        if (task.atMs > this.nowMs || this.tasks.get(key) !== task) continue;
        this.tasks.delete(key);
        await task.run();
      }
      await settleMicrotasks();
    }
  }
}

interface SequencedFrame {
  readonly seq: number;
  readonly contextId: string;
  readonly audio: Uint8Array;
}

class ReorderBuffer {
  private readonly waiting = new Map<number, SequencedFrame>();
  private readonly gapKey: string;
  private nextSeq = 1;
  private lastAccepted = 0;
  private gapArmed = false;
  inOrder = true;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly windowMs: number,
    private readonly accept: (frame: SequencedFrame) => void,
    name: string,
  ) {
    this.gapKey = `media.eval.reorder.${name}`;
  }

  receive(frame: SequencedFrame): void {
    if (frame.seq < this.nextSeq) return;
    this.waiting.set(frame.seq, frame);
    this.drain();
  }

  private drain(): void {
    for (let frame = this.waiting.get(this.nextSeq); frame; frame = this.waiting.get(this.nextSeq)) {
      this.waiting.delete(frame.seq);
      this.nextSeq = frame.seq + 1;
      this.inOrder &&= frame.seq > this.lastAccepted;
      this.lastAccepted = frame.seq;
      this.cancelGap();
      this.accept(frame);
    }
    if (this.waiting.size === 0 || this.gapArmed) return;
    this.gapArmed = true;
    this.scheduler.schedule(this.gapKey, this.windowMs, () => {
      this.gapArmed = false;
      this.nextSeq = Math.min(...this.waiting.keys());
      this.drain();
    });
  }

  private cancelGap(): void {
    if (!this.gapArmed) return;
    this.gapArmed = false;
    this.scheduler.cancel(this.gapKey);
  }
}

class PitchTranscriber implements VoicePlugin {
  private readonly words: string[] = [];
  private readonly subscriptions: Array<() => void> = [];
  private frames = 0;

  constructor(
    private readonly clock: Scheduler,
    private readonly failsInContext: string | null,
  ) {}

  async initialize(bus: PipelineBus): Promise<void> {
    this.subscriptions.push(
      bus.on("stt.audio", ({ contextId, audio }) => {
        this.hear(audio);
        this.frames = contextId === this.failsInContext ? this.frames + 1 : 0;
        if (this.frames !== PRIMARY_STT_FAILS_AT_FRAME) return;
        bus.push(Route.Critical, {
          kind: "stt.error",
          contextId,
          timestampMs: 0,
          component: "stt",
          category: ErrorCategory.NetworkTimeout,
          cause: new Error("stream reset"),
          isRecoverable: false,
        } satisfies SttErrorPacket);
      }),
      bus.on("stt.finalize", ({ contextId }) => {
        this.clock.schedule("media.eval.stt", STT_FINAL_MS, () => {
          const text = this.words.splice(0).join(" ");
          bus.push(Route.Main, {
            kind: "stt.result",
            contextId,
            timestampMs: 0,
            text,
            confidence: 1,
            isTurnFinal: true,
          } satisfies SttResultPacket);
        });
      }),
    );
  }

  async close(): Promise<void> {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
  }

  private hear(audio: Uint8Array): void {
    const samples = pcm16BytesToSamples(audio);
    const energies = VOCABULARY.map((word) => toneEnergy(samples, pitchHz(word)));
    const word = VOCABULARY[energies.indexOf(Math.max(...energies))];
    if (word !== undefined && word !== this.words.at(-1)) this.words.push(word);
  }
}

class PacedSynthesizer implements VoicePlugin {
  private readonly subscriptions: Array<() => void> = [];
  private text = "";

  constructor(
    private readonly clock: Scheduler,
    private readonly failsInContext: string | null,
  ) {}

  async initialize(bus: PipelineBus): Promise<void> {
    this.subscriptions.push(
      bus.on("tts.text", ({ text }) => {
        this.text = appendVoiceText(this.text, text);
      }),
      bus.on("tts.done", ({ contextId }) => {
        const words = this.text.split(" ");
        this.text = "";
        if (contextId === this.failsInContext) {
          bus.push(
            Route.Critical,
            make.ttsError(contextId, 0, new Error("socket closed"), ErrorCategory.NetworkTimeout, false),
          );
          return;
        }
        this.clock.schedule("media.eval.tts", TTS_FIRST_BYTE_MS, () => this.speak(bus, contextId, words));
      }),
    );
  }

  async close(): Promise<void> {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
  }

  private speak(bus: PipelineBus, contextId: string, words: readonly string[]): void {
    bus.push(Route.Main, {
      kind: "tts.word_timestamps",
      contextId,
      timestampMs: 0,
      words: words.map((word, i) => ({ word, startMs: i * WORD_MS, endMs: (i + 1) * WORD_MS })),
    } satisfies TextToSpeechWordTimestampsPacket);
    bus.push(Route.Media, {
      kind: "tts.audio",
      contextId,
      timestampMs: 0,
      audio: generateSyntheticSpeechPcm16(words.length * WORD_MS, SAMPLE_RATE_HZ),
      sampleRateHz: SAMPLE_RATE_HZ,
    } satisfies TextToSpeechAudioPacket);
    bus.push(Route.Main, { kind: "tts.end", contextId, timestampMs: 0 });
  }
}

interface Playout {
  readonly contextId: string;
  readonly startedAtMs: number;
}

class MediaPlaneEvaluation {
  private readonly clock = new VirtualClock();
  private readonly media = new MediaPlane();
  private readonly ledger = new PlayoutLedger(this.clock);
  private readonly bus = new PipelineBusImpl();
  private readonly uplink: NetworkImpairmentChannel<SequencedFrame>;
  private readonly downlink: NetworkImpairmentChannel<SequencedFrame>;
  private readonly serverReceiver: ReorderBuffer;
  private readonly clientReceiver: ReorderBuffer;
  private readonly endpoint: DeadlineTimer;
  private readonly stt: SttFailoverPool;
  private readonly tts: TtsFailoverPool;
  private readonly switchedTurns = new Set<string>();
  private readonly answeredTurns = new Set<string>();
  private readonly transcripts: string[] = [];
  private readonly deliveredSequences: number[] = [];
  private busLoop: Promise<void> = Promise.resolve();
  private turn: ScriptedTurn = SCRIPT[0]!;
  private uplinkSeq = 0;
  private heldText = "";
  private sawHold = false;
  private mergedHeldTurn = false;
  private queuedOutboundFrames = 0;
  private speechEndedAtMs = 0;
  private playout: Playout | null = null;
  private bargeIn: HeardPrefixVerdict | null = null;
  private v2vMs = 0;
  private providerErrors = 0;

  constructor(profile: NetworkImpairmentProfile) {
    const { clock } = this;
    const reorderWindowMs = profile.maxJitterMs - profile.minJitterMs;
    this.serverReceiver = new ReorderBuffer(clock, reorderWindowMs, (frame) => this.serverHears(frame), "server");
    this.clientReceiver = new ReorderBuffer(clock, reorderWindowMs, (frame) => this.clientHears(frame), "client");
    this.uplink = new NetworkImpairmentChannel(clock, profile, (frame) => this.serverReceiver.receive(frame), "uplink");
    this.downlink = new NetworkImpairmentChannel(
      clock,
      { ...profile, seed: profile.seed ^ 0x9e3779b9 },
      (frame) => this.clientReceiver.receive(frame),
      "downlink",
    );
    this.endpoint = new DeadlineTimer(clock, "media.eval.endpoint", clock.now, () => {
      this.bus.push(Route.Main, make.finalizeStt(this.turn.contextId, clock.now()));
    });
    const breaker = new ProviderCircuitBreaker({ scheduler: clock });
    this.stt = new SttFailoverPool({
      candidates: candidates("stt", (failsIn) => new PitchTranscriber(clock, failsIn), "turn-3"),
      breaker,
    });
    this.tts = new TtsFailoverPool({
      candidates: candidates("tts", (failsIn) => new PacedSynthesizer(clock, failsIn), FAILING_TTS_CONTEXT),
      breaker,
      firstByteTimeoutMs: FIRST_BYTE_TIMEOUT_MS,
      scheduler: clock,
    });
  }

  async run(): Promise<MediaEvalReport> {
    this.wire();
    this.busLoop = this.bus.start();
    await this.stt.initialize(this.bus, {});
    await this.tts.initialize(this.bus, {});
    for (const turn of SCRIPT) {
      this.turn = turn;
      this.bus.push(Route.Main, {
        kind: "turn.change",
        contextId: turn.contextId,
        previousContextId: "",
        reason: "media_eval",
        timestampMs: this.clock.now(),
      });
      this.speak(turn.speech);
      await this.clock.runUntilIdle();
    }
    return this.report();
  }

  async close(): Promise<void> {
    await this.stt.close();
    await this.tts.close();
    this.media.close();
    this.ledger.clearAll();
    this.bus.stop();
    await this.busLoop;
  }

  private wire(): void {
    this.media.onInbound(({ bytes, contextId, seq }) => {
      this.deliveredSequences.push(seq);
      this.bus.push(Route.Media, make.sttAudio(contextId, this.clock.now(), bytes));
    });
    this.media.onOutbound(({ bytes, contextId, seq }) => this.downlink.send({ seq, contextId, audio: bytes }));
    this.bus.on("stt.result", (pkt) => {
      this.transcripts.push(pkt.text);
      this.think(pkt.contextId, pkt.text);
    });
    this.bus.on("tts.word_timestamps", ({ contextId, words }) => this.ledger.noteWordTimestamps(contextId, words));
    this.bus.on("tts.audio", (pkt) => this.paceOutbound(pkt as TextToSpeechAudioPacket));
    this.bus.on("metric.conversation", ({ name, contextId }) => {
      if (name.endsWith(".switched")) this.switchedTurns.add(contextId);
    });
    for (const kind of ["stt.error", "tts.error"] as const) {
      this.bus.on(kind, () => {
        this.providerErrors += 1;
      });
    }
  }

  private speak(speech: string): void {
    const { contextId } = this.turn;
    const frames = speech
      .split(" ")
      .flatMap((word) => split(generateSyntheticSpeechPcm16(WORD_MS, SAMPLE_RATE_HZ, pitchHz(word)), FRAME_MS));
    frames.forEach((audio, i) => {
      this.clock.schedule(`media.eval.microphone.${String(i)}`, i * FRAME_MS, () => {
        this.uplinkSeq += 1;
        this.speechEndedAtMs = this.clock.now() + FRAME_MS;
        this.uplink.send({ seq: this.uplinkSeq, contextId, audio });
      });
    });
  }

  private serverHears({ audio, contextId }: SequencedFrame): void {
    this.endpoint.arm(ENDPOINT_SILENCE_MS);
    this.media.pushInbound(audio, SAMPLE_RATE_HZ, contextId, this.clock.now());
  }

  private think(contextId: string, text: string): void {
    const request = appendVoiceText(this.heldText, text);
    this.clock.schedule("media.eval.llm", LLM_FIRST_TOKEN_MS, () => {
      const filter = new TurnCompletionStreamFilter();
      const streamed = this.turn.llmDeltas.map((delta) => filter.push(delta).emit).join("");
      const { tag, emit } = filter.finish();
      if (tag !== "complete") {
        this.sawHold = true;
        this.heldText = request;
        return;
      }
      this.heldText = "";
      this.mergedHeldTurn ||= this.sawHold && request === MERGED_REQUEST;
      const reply = streamed + emit;
      this.ledger.noteEmittedText(contextId, reply);
      this.bus.push(Route.Main, make.ttsText(contextId, this.clock.now(), reply));
      this.bus.push(Route.Main, make.ttsDone(contextId, this.clock.now(), reply));
    });
  }

  private paceOutbound({ audio, contextId }: TextToSpeechAudioPacket): void {
    const frames = split(audio, FRAME_MS);
    this.queuedOutboundFrames = frames.length;
    this.ledger.noteAudio(contextId, frames.length * FRAME_MS, this.clock.now());
    frames.forEach((frame, i) => {
      this.clock.schedule(outboundFrameKey(i), i * FRAME_MS, () => {
        this.media.pushOutbound(frame, SAMPLE_RATE_HZ, contextId, this.clock.now());
      });
    });
    this.clock.schedule("media.eval.playout_drained", frames.length * FRAME_MS + THINK_MS, () => {
      if (this.playout?.contextId !== contextId) return;
      this.ledger.noteProgress(contextId, true, frames.length * FRAME_MS);
      this.playout = null;
    });
  }

  private clientHears({ contextId }: SequencedFrame): void {
    if (this.playout || this.answeredTurns.has(contextId)) return;
    this.answeredTurns.add(contextId);
    this.playout = { contextId, startedAtMs: this.clock.now() };
    if (contextId === SCRIPT[0]!.contextId) this.v2vMs = this.clock.now() - this.speechEndedAtMs;
    if (this.turn.bargeIn) this.clock.schedule("media.eval.barge_in", BARGE_IN_AFTER_MS, () => this.interrupt());
  }

  private interrupt(): void {
    const { playout } = this;
    if (!playout) return;
    this.ledger.noteProgress(playout.contextId, false, this.clock.now() - playout.startedAtMs);
    this.bargeIn = this.ledger.commitBargeIn(playout.contextId);
    this.playout = null;
    this.bus.push(Route.Critical, make.interruptTts(playout.contextId, this.clock.now()));
    for (let i = 0; i < this.queuedOutboundFrames; i += 1) this.clock.cancel(outboundFrameKey(i));
    this.media.resetOutbound();
  }

  private report(): MediaEvalReport {
    const [up, down] = [this.uplink.stats, this.downlink.stats];
    return {
      framesDelivered: up.delivered + down.delivered,
      framesDropped: up.dropped + down.dropped,
      framesReordered: up.reordered + down.reordered,
      maxJitterMs: Math.max(up.maxJitterMs, down.maxJitterMs),
      monotonicSequenceValid:
        this.serverReceiver.inOrder &&
        this.clientReceiver.inOrder &&
        this.deliveredSequences.every((seq, i, all) => i === 0 || seq > all[i - 1]!),
      turnCompletionHeldAndMerged: this.mergedHeldTurn,
      bargeInHeardPrefixPrecision: this.bargeIn?.precision ?? "unavailable",
      bargeInHeardText: this.bargeIn?.heard ?? "",
      bargeInPlayedOutMs: this.bargeIn?.playedOutMs ?? 0,
      failoverRecoveredTurns: [...this.switchedTurns].filter((id) => this.answeredTurns.has(id)).length,
      simulatedV2vMs: this.v2vMs,
      transcripts: this.transcripts,
      providerErrors: this.providerErrors,
    };
  }
}

function candidates(
  slot: string,
  create: (failsInContext: string | null) => VoicePlugin,
  failsInContext: string,
): FailoverCandidate[] {
  return [
    { id: "primary", provider: `eval-${slot}-a`, model: "m", createPlugin: () => create(failsInContext) },
    { id: "backup", provider: `eval-${slot}-b`, model: "m", createPlugin: () => create(null) },
  ];
}

function split(audio: Uint8Array, frameMs: number): Uint8Array[] {
  const frameBytes = (SAMPLE_RATE_HZ / 1000) * frameMs * 2;
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < audio.byteLength; offset += frameBytes) {
    frames.push(audio.subarray(offset, offset + frameBytes));
  }
  return frames;
}

function toneEnergy(samples: Int16Array, frequencyHz: number): number {
  let real = 0;
  let imaginary = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const phase = (2 * Math.PI * frequencyHz * i) / SAMPLE_RATE_HZ;
    real += samples[i]! * Math.cos(phase);
    imaginary += samples[i]! * Math.sin(phase);
  }
  return real * real + imaginary * imaginary;
}

function outboundFrameKey(index: number): string {
  return `media.eval.outbound.${String(index)}`;
}

function assertProfile({ lossRate, burstLossProbability, minJitterMs, maxJitterMs }: NetworkImpairmentProfile): void {
  for (const [name, value] of Object.entries({ lossRate, burstLossProbability })) {
    if (!(value >= 0 && value <= 1)) throw new Error(`NetworkImpairmentProfile.${name} must be between 0 and 1`);
  }
  if (!(minJitterMs >= 0 && maxJitterMs >= minJitterMs)) {
    throw new Error("NetworkImpairmentProfile jitter must satisfy 0 <= minJitterMs <= maxJitterMs");
  }
}

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < SETTLE_MICROTASKS; i += 1) await Promise.resolve();
}
