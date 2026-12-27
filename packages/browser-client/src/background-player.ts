import { VoiceLevel } from "@kuralle-syrinx/core/audio";

export interface ClientBackgroundSound {
  readonly pcm: Int16Array;
  readonly sampleRateHz: number;
  readonly gain?: number;
}

export interface ClientBackground {
  readonly ambient?: ClientBackgroundSound;
  readonly thinking?: ClientBackgroundSound;
  readonly duckWhileSpeaking?: number;
  readonly followVoiceLevel?: boolean;
}

const DEFAULT_AMBIENT_GAIN = 0.25;
const DEFAULT_THINKING_GAIN = 0.4;
const DEFAULT_DUCK = 0.63;
const DUCK_DOWN_SECONDS = 0.06;
const DUCK_UP_SECONDS = 0.5;
const THINKING_DELAY_SECONDS = 0.25;
const THINKING_FADE_SECONDS = 0.08;

interface Loop {
  readonly source: AudioBufferSourceNode;
  readonly level: GainNode;
  readonly gain: number;
}

export class BackgroundPlayer {
  private readonly voiceLevel: VoiceLevel | null;
  private readonly duck: number;
  private room: Loop | null = null;
  private typing: Loop | null = null;

  constructor(
    private readonly context: AudioContext,
    private readonly background: ClientBackground,
  ) {
    this.voiceLevel = background.followVoiceLevel ? new VoiceLevel() : null;
    this.duck = background.duckWhileSpeaking ?? DEFAULT_DUCK;
  }

  start(): void {
    if (this.room || this.typing) return;
    const { ambient, thinking } = this.background;
    if (ambient) this.room = this.loop(ambient, ambient.gain ?? DEFAULT_AMBIENT_GAIN);
    if (thinking) this.typing = this.loop(thinking, thinking.gain ?? DEFAULT_THINKING_GAIN);
    this.roomTo(1, this.context.currentTime, DUCK_UP_SECONDS);
  }

  stop(): void {
    for (const loop of [this.room, this.typing]) {
      loop?.source.stop();
      loop?.level.disconnect();
    }
    this.room = null;
    this.typing = null;
  }

  replyPending(): void {
    if (!this.typing) return;
    const startsAt = this.context.currentTime + THINKING_DELAY_SECONDS;
    this.typing.level.gain.setTargetAtTime(this.typing.gain * this.scale, startsAt, THINKING_FADE_SECONDS);
  }

  replySettled(): void {
    if (!this.typing) return;
    const now = this.context.currentTime;
    this.typing.level.gain.cancelScheduledValues(now);
    this.typing.level.gain.setTargetAtTime(0, now, THINKING_FADE_SECONDS);
  }

  voice(pcm16: Int16Array, sampleRateHz: number, endsInSeconds: number): void {
    this.voiceLevel?.hear(pcm16, sampleRateHz);
    this.replySettled();
    const now = this.context.currentTime;
    this.room?.level.gain.cancelScheduledValues(now);
    this.roomTo(this.duck, now, DUCK_DOWN_SECONDS);
    this.roomTo(1, now + endsInSeconds, DUCK_UP_SECONDS);
  }

  voiceCleared(): void {
    const now = this.context.currentTime;
    this.room?.level.gain.cancelScheduledValues(now);
    this.roomTo(1, now, DUCK_UP_SECONDS);
    this.replySettled();
  }

  private get scale(): number {
    return this.voiceLevel?.scale ?? 1;
  }

  private roomTo(share: number, atSeconds: number, glideSeconds: number): void {
    this.room?.level.gain.setTargetAtTime(this.room.gain * this.scale * share, atSeconds, glideSeconds);
  }

  private loop(sound: ClientBackgroundSound, gain: number): Loop {
    const buffer = this.context.createBuffer(1, sound.pcm.length, sound.sampleRateHz);
    buffer.copyToChannel(Float32Array.from(sound.pcm, (sample) => sample / 32768), 0);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const level = this.context.createGain();
    level.gain.value = 0;
    source.connect(level);
    level.connect(this.context.destination);
    source.start();
    return { source, level, gain };
  }
}
