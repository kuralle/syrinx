import type { InteractionBackchannelPacket, VoiceAgentSession } from "@kuralle-syrinx/core";
import { Route } from "@kuralle-syrinx/core";
import { VoiceLevel, pcm16BytesToSamples, pcm16SamplesToBytes, resamplePcm16 } from "@kuralle-syrinx/core/audio";

export interface BackgroundAudioSource {
  readonly pcm: Int16Array;
  readonly sampleRateHz: number;
  readonly gain?: number;
}

export interface BackgroundAudioConfig {
  readonly ambient?: BackgroundAudioSource;
  readonly thinking?: BackgroundAudioSource;
  readonly cues?: Readonly<Record<string, BackgroundAudioSource>>;
  readonly duckWhileSpeaking?: number;
  readonly fadeMs?: number;
  readonly voiceRoom?: number;
  readonly followVoiceLevel?: boolean;
}

const DEFAULT_AMBIENT_GAIN = 0.25;
const DEFAULT_THINKING_GAIN = 0.4;
const DEFAULT_CUE_GAIN = 0.65;
const DEFAULT_DUCK = 0.63;
const DEFAULT_FADE_MS = 250;
const DUCK_DOWN_MS = 60;
const DUCK_UP_MS = 500;
const CUE_THINKING_DUCK = 0.25;
const LOOP_JOIN_MS = 2000;
const THINKING_DELAY_MS = 250;

class Clip {
  private readonly byRate = new Map<number, Int16Array>();
  private position = 0;
  private positionRateHz: number;

  constructor(
    private readonly source: BackgroundAudioSource,
    readonly gain: number,
    private readonly loops: boolean,
  ) {
    this.positionRateHz = source.sampleRateHz;
  }

  get finished(): boolean {
    return !this.loops && this.position >= this.samples(this.positionRateHz).length;
  }

  addTo(target: Float64Array, rateHz: number, gainAt: (i: number) => number): void {
    const samples = this.samples(rateHz);
    if (samples.length === 0) return;
    for (let i = 0; i < target.length; i += 1) {
      if (this.position >= samples.length) {
        if (!this.loops) return;
        this.position = 0;
      }
      target[i]! += samples[this.position]! * this.gain * gainAt(i);
      this.position += 1;
    }
  }

  private samples(rateHz: number): Int16Array {
    let samples = this.byRate.get(rateHz);
    if (!samples) {
      samples = resamplePcm16(this.source.pcm, this.source.sampleRateHz, rateHz);
      if (this.loops) samples = joinEnds(samples, rateHz);
      this.byRate.set(rateHz, samples);
    }
    if (this.positionRateHz !== rateHz) {
      this.position = Math.round((this.position * rateHz) / this.positionRateHz);
      this.positionRateHz = rateHz;
    }
    return samples;
  }
}

function joinEnds(samples: Int16Array, rateHz: number): Int16Array {
  if (samples.length < rateHz) return samples;
  const joinLength = Math.min(Math.round((LOOP_JOIN_MS / 1000) * rateHz), Math.floor(samples.length / 10));
  const bodyLength = samples.length - joinLength;
  const joined = samples.slice(0, bodyLength);
  for (let i = 0; i < joinLength; i += 1) {
    const angle = (i / joinLength) * (Math.PI / 2);
    joined[i] = clamp16(samples[i]! * Math.sin(angle) + samples[bodyLength + i]! * Math.cos(angle));
  }
  return joined;
}

class Fade {
  private progress = 0;

  constructor(private readonly durationMs: number) {}

  audible(open: boolean): boolean {
    return open || (this.durationMs > 0 && this.progress > 0);
  }

  next(open: boolean, rateHz: number): number {
    const step = this.durationMs > 0 ? 1000 / (this.durationMs * rateHz) : 1;
    if (this.durationMs <= 0) this.progress = open ? 1 : 0;
    const gain = Math.sin(this.progress * (Math.PI / 2));
    this.progress = Math.min(1, Math.max(0, this.progress + (open ? step : -step)));
    return gain;
  }
}

class VoiceRoom {
  private static readonly TAPS = 160;
  private static readonly TAIL_MS = 180;
  private static readonly DECAY_MS = 35;
  private rateHz = 0;
  private readonly delays = new Int32Array(VoiceRoom.TAPS);
  private readonly gains = new Float64Array(VoiceRoom.TAPS);
  private history = new Float64Array(0);
  private cursor = 0;

  constructor(private readonly wet: number) {}

  addTo(target: Float64Array, speech: Int16Array, rateHz: number): void {
    if (rateHz !== this.rateHz) this.build(rateHz);
    const { history, delays, gains } = this;
    const mask = history.length - 1;
    for (let i = 0; i < speech.length; i += 1) {
      history[this.cursor & mask] = speech[i]!;
      let reflected = 0;
      for (let tap = 0; tap < delays.length; tap += 1) {
        reflected += history[(this.cursor - delays[tap]!) & mask]! * gains[tap]!;
      }
      target[i]! += reflected;
      this.cursor += 1;
    }
  }

  private build(rateHz: number): void {
    const tailLength = Math.round((VoiceRoom.TAIL_MS / 1000) * rateHz);
    this.rateHz = rateHz;
    this.cursor = 0;
    this.history = new Float64Array(2 ** Math.ceil(Math.log2(tailLength + 1)));
    let seed = 7;
    const random = (): number => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    let energy = 0;
    for (let tap = 0; tap < VoiceRoom.TAPS; tap += 1) {
      const atMs = 6 + ((tap + random()) / VoiceRoom.TAPS) * (VoiceRoom.TAIL_MS - 6);
      this.delays[tap] = Math.min(tailLength, Math.round((atMs / 1000) * rateHz));
      this.gains[tap] = (random() < 0.5 ? -1 : 1) * Math.exp(-atMs / VoiceRoom.DECAY_MS);
      energy += this.gains[tap]! ** 2;
    }
    const scale = this.wet / Math.sqrt(energy);
    for (let tap = 0; tap < VoiceRoom.TAPS; tap += 1) this.gains[tap]! *= scale;
  }
}

function clamp16(value: number): number {
  const rounded = Math.round(value);
  return rounded > 32767 ? 32767 : rounded < -32768 ? -32768 : rounded;
}

export class BackgroundAudioMixer {
  private readonly ambient: Clip | null;
  private readonly thinking: Clip | null;
  private readonly cueCatalog: ReadonlyMap<string, BackgroundAudioSource>;
  private readonly duck: number;
  private readonly fadeMs: number;
  private readonly voiceRoom: VoiceRoom | null;
  private readonly voiceLevel: VoiceLevel | null;
  private readonly ambientFade: Fade;
  private readonly thinkingFade: Fade;
  private duckGain = 1;
  private thinkingOn = false;
  private thinkingDelayMs = 0;
  private pendingCue: Clip | null = null;

  constructor(config: BackgroundAudioConfig) {
    this.ambient = config.ambient ? new Clip(config.ambient, config.ambient.gain ?? DEFAULT_AMBIENT_GAIN, true) : null;
    this.thinking = config.thinking
      ? new Clip(config.thinking, config.thinking.gain ?? DEFAULT_THINKING_GAIN, true)
      : null;
    this.cueCatalog = new Map(Object.entries(config.cues ?? {}));
    this.duck = config.duckWhileSpeaking ?? DEFAULT_DUCK;
    this.fadeMs = config.fadeMs ?? DEFAULT_FADE_MS;
    this.voiceRoom = config.voiceRoom ? new VoiceRoom(config.voiceRoom) : null;
    this.voiceLevel = config.followVoiceLevel ? new VoiceLevel() : null;
    this.ambientFade = new Fade(this.fadeMs);
    this.thinkingFade = new Fade(this.fadeMs);
  }

  get hasSources(): boolean {
    return this.ambient !== null || this.thinking !== null || this.cueCatalog.size > 0;
  }

  hasCue(cueId: string): boolean {
    return this.cueCatalog.has(cueId);
  }

  queueCue(cueId: string): boolean {
    const source = this.cueCatalog.get(cueId);
    if (!source) return false;
    this.pendingCue = new Clip(source, source.gain ?? DEFAULT_CUE_GAIN, false);
    return true;
  }

  setThinking(on: boolean, delayMs = 0): void {
    if (on && !this.thinkingOn) this.thinkingDelayMs = delayMs;
    this.thinkingOn = on;
  }

  mix(chunk: Uint8Array, sampleRateHz: number): Uint8Array {
    if (!this.hasSources && !this.voiceRoom) return chunk;
    const speech = pcm16BytesToSamples(chunk);
    this.voiceLevel?.hear(speech, sampleRateHz);
    const mixBuf = Float64Array.from(speech);
    this.voiceRoom?.addTo(mixBuf, speech, sampleRateHz);
    this.addBed(mixBuf, sampleRateHz, this.duck);
    return pcm16SamplesToBytes(Int16Array.from(mixBuf, clamp16));
  }

  idleFrame(frameMs: number, sampleRateHz: number): Uint8Array | null {
    if (!this.ambient && !this.thinkingAudible && !this.pendingCue) return null;
    const mixBuf = new Float64Array(Math.max(1, Math.round((frameMs / 1000) * sampleRateHz)));
    this.addBed(mixBuf, sampleRateHz, 1);
    if (this.pendingCue) {
      this.pendingCue.addTo(mixBuf, sampleRateHz, () => 1);
      if (this.pendingCue.finished) this.pendingCue = null;
    }
    return pcm16SamplesToBytes(Int16Array.from(mixBuf, clamp16));
  }

  private get thinkingAudible(): boolean {
    return this.thinking !== null && this.thinkingFade.audible(this.thinkingOn);
  }

  private addBed(mixBuf: Float64Array, rateHz: number, duckTarget: number): void {
    const bed = this.bedGains(mixBuf.length, rateHz, duckTarget);
    this.ambient?.addTo(mixBuf, rateHz, (i) => bed[i]! * this.ambientFade.next(true, rateHz));

    const delaySamples = Math.round((this.thinkingDelayMs / 1000) * rateHz);
    this.thinkingDelayMs = Math.max(0, this.thinkingDelayMs - (mixBuf.length / rateHz) * 1000);
    if (!this.thinkingAudible) return;
    const cueDuck = this.pendingCue ? CUE_THINKING_DUCK : 1;
    this.thinking?.addTo(
      mixBuf,
      rateHz,
      (i) => bed[i]! * cueDuck * this.thinkingFade.next(this.thinkingOn && i >= delaySamples, rateHz),
    );
  }

  private bedGains(length: number, rateHz: number, target: number): Float64Array {
    const gains = new Float64Array(length);
    const level = this.voiceLevel?.scale ?? 1;
    const glideMs = target < this.duckGain ? DUCK_DOWN_MS : DUCK_UP_MS;
    const share = this.fadeMs > 0 ? 1 - Math.exp(-1000 / (glideMs * rateHz)) : 1;
    for (let i = 0; i < length; i += 1) {
      this.duckGain += (target - this.duckGain) * share;
      gains[i] = this.duckGain * level;
    }
    return gains;
  }
}

export function wireBackgroundThinking(session: VoiceAgentSession, mixer: BackgroundAudioMixer): void {
  let toolRunning = false;
  let replyPending = false;
  const update = (): void => mixer.setThinking(toolRunning || replyPending, toolRunning ? 0 : THINKING_DELAY_MS);
  const replySettled = (): void => {
    replyPending = false;
    update();
  };
  session.on("tool_call_cue", (event) => {
    toolRunning = event.phase === "started" || event.phase === "delayed";
    update();
  });
  session.bus.on("eos.turn_complete", () => {
    replyPending = true;
    update();
  });
  for (const kind of ["tts.audio", "tts.end", "tts.error", "llm.error", "interrupt.tts", "vad.speech_started"] as const) {
    session.bus.on(kind, replySettled);
  }
}

export function wireBackgroundBackchannel(session: VoiceAgentSession, mixer: BackgroundAudioMixer): void {
  session.bus.on("interaction.backchannel", (pkt) => {
    const backchannel = pkt as InteractionBackchannelPacket;
    if (mixer.queueCue(backchannel.cue)) return;
    session.bus.push(Route.Background, {
      kind: "metric.conversation",
      contextId: backchannel.contextId,
      timestampMs: backchannel.timestampMs,
      name: "backchannel.suppressed_missing_asset",
      value: backchannel.cue,
    });
  });
}

export function wireBackgroundAudio(session: VoiceAgentSession, mixer: BackgroundAudioMixer): void {
  wireBackgroundThinking(session, mixer);
  wireBackgroundBackchannel(session, mixer);
}
