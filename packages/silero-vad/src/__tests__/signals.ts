const SAMPLE_RATE_HZ = 16000;
const FRAME = 512;
const VOWEL_FORMANTS_HZ = [
  [730, 1090, 2440],
  [270, 2290, 3010],
  [570, 840, 2410],
] as const;

export type Signal = (sampleIndex: number) => number;

export function frames(count: number, signal: Signal): Int16Array[] {
  return Array.from({ length: count }, (_, frame) =>
    Int16Array.from({ length: FRAME }, (_, i) =>
      Math.max(-32768, Math.min(32767, Math.round(32767 * signal(frame * FRAME + i)))),
    ),
  );
}

export const silence: Signal = () => 0;

export const sine: Signal = (n) => 0.4 * Math.sin((2 * Math.PI * 440 * n) / SAMPLE_RATE_HZ);

export function noise(seed: number): Signal {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return 0.3 * ((state / 2 ** 32) * 2 - 1);
  };
}

export function speech(): Signal {
  let phase = 0;
  return (n) => {
    const t = n / SAMPLE_RATE_HZ;
    const pitchHz = 120 + 25 * Math.sin(2 * Math.PI * 2.5 * t);
    phase += (2 * Math.PI * pitchHz) / SAMPLE_RATE_HZ;
    const formants = VOWEL_FORMANTS_HZ[Math.floor(t / 0.16) % VOWEL_FORMANTS_HZ.length]!;
    let sample = 0;
    for (let harmonic = 1; harmonic <= 30; harmonic += 1) {
      let gain = 0;
      for (const formantHz of formants) gain += 1 / (1 + ((pitchHz * harmonic - formantHz) / 90) ** 2);
      sample += gain * Math.sin(phase * harmonic);
    }
    return 0.16 * sample * (0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t - Math.PI / 2));
  };
}

export function goldenSegments(): { readonly beforeReset: Int16Array[]; readonly afterReset: Int16Array[] } {
  return {
    beforeReset: [...frames(2, silence), ...frames(10, speech()), ...frames(3, sine), ...frames(3, noise(7))],
    afterReset: frames(6, speech()),
  };
}
