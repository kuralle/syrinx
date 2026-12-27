export const REFERENCE_VOICE_RMS = 2000;

const FASTEST_CHANGE_PER_SECOND = 3;
const QUIETEST_SPEECH_RMS = 100;
const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

export class VoiceLevel {
  private rms = 0;

  get scale(): number {
    if (this.rms === 0) return 1;
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.rms / REFERENCE_VOICE_RMS));
  }

  hear(samples: Int16Array, sampleRateHz: number): void {
    let energy = 0;
    for (let i = 0; i < samples.length; i += 1) energy += samples[i]! * samples[i]!;
    const rms = Math.sqrt(energy / Math.max(1, samples.length));
    if (rms < QUIETEST_SPEECH_RMS) return;
    if (this.rms === 0) {
      this.rms = rms;
      return;
    }
    const share = 1 - Math.exp((-FASTEST_CHANGE_PER_SECOND * samples.length) / sampleRateHz);
    this.rms += (rms - this.rms) * share;
  }
}
