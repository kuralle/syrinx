import { officeBackground } from "@kuralle-syrinx/core/office-sounds";
import { describe, expect, it } from "vitest";
import { BackgroundAudioMixer, type BackgroundAudioConfig } from "./background-audio.js";

function source(pcm: Int16Array, gain = 1, sampleRateHz = 16000) {
  return { pcm, sampleRateHz, gain };
}
function constant(value: number, length = 160): Int16Array {
  return new Int16Array(length).fill(value);
}
function ramp(length: number, first = 0): Int16Array {
  return Int16Array.from({ length }, (_, i) => i + first);
}

function createMixer(config: BackgroundAudioConfig) {
  const mixer = new BackgroundAudioMixer({ fadeMs: 0, ...config });
  const samplesOf = (bytes: Uint8Array): number[] =>
    Array.from(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2));
  return {
    mixer,
    mix: (samples: number[]): number[] => samplesOf(mixer.mix(new Uint8Array(Int16Array.from(samples).buffer), 16000)),
    idle: (durationMs: number): number[] | null => {
      const frame = mixer.idleFrame(durationMs, 16000);
      return frame && samplesOf(frame);
    },
  };
}

describe("BackgroundAudioMixer", () => {
  it("mixes ducked ambient into a TTS chunk and full-gain ambient into idle frames", () => {
    const { mix, idle } = createMixer({ ambient: source(constant(1000), 0.5), duckWhileSpeaking: 0.5 });
    expect(mix([0, 0, 0, 0])).toEqual([250, 250, 250, 250]);
    expect(idle(1)).toEqual(Array(16).fill(500));
  });

  it("keeps the ambient position continuous across mix and idle frames", () => {
    const { mix, idle } = createMixer({ ambient: source(ramp(1000)), duckWhileSpeaking: 1 });
    expect(mix([0, 0, 0, 0])).toEqual([0, 1, 2, 3]);
    expect(idle(1)![0]).toBe(4);
    expect(mix([0, 0])).toEqual([20, 21]);
  });

  it.each([
    ["loops the ambient source past its end", source(ramp(4, 1)), Array(10).fill(0), [1, 2, 3, 4, 1, 2, 3, 4, 1, 2]],
    ["resamples sources to the wire rate", source(constant(800, 80), 1, 8000), Array(8).fill(0), Array(8).fill(800)],
    ["clips the sum to int16 range", source(constant(20000, 16)), [30000, -30000], [32767, -10000]],
  ])("%s", (_case, ambient, speech, expected) => {
    expect(createMixer({ ambient, duckWhileSpeaking: 1 }).mix(speech)).toEqual(expected);
  });

  it("plays the thinking loop only while thinking, and carries on where it left off", () => {
    const { mixer, idle } = createMixer({ thinking: source(ramp(100)) });
    expect(idle(1)).toBeNull();
    mixer.setThinking(true);
    expect(idle(1)).toEqual([...ramp(16)]);
    mixer.setThinking(false);
    expect(idle(1)).toBeNull();
    mixer.setThinking(true);
    expect(idle(1)![0]).toBe(16);
  });

  it("waits before the thinking sound when asked to", () => {
    const { mixer, idle } = createMixer({ thinking: source(constant(1000)) });
    mixer.setThinking(true, 2);
    expect(idle(3)).toEqual([...Array(32).fill(0), ...Array(16).fill(1000)]);
  });

  it("passes TTS through untouched when no sources are configured", () => {
    const { mixer, mix, idle } = createMixer({ fadeMs: undefined });
    expect(mix([1, 2, 3])).toEqual([1, 2, 3]);
    expect(idle(20)).toBeNull();
    expect(mixer.hasSources).toBe(false);
  });

  it("fades the ambient bed in at start instead of hard-cutting (equal-power ramp)", () => {
    const { idle } = createMixer({ ambient: source(constant(1000)), fadeMs: 1 });
    const samples = idle(1)!;
    expect(samples[0]).toBe(0);
    expect(samples[8]!).toBeGreaterThan(400);
    expect(samples[8]!).toBeLessThan(900);
    expect(idle(1)).toEqual(Array(16).fill(1000));
  });

  it("fades each thinking episode in from silence and out on stop, then goes silent", () => {
    const { mixer, idle } = createMixer({ thinking: source(constant(1000, 1000)), fadeMs: 1 });
    mixer.setThinking(true);
    expect(idle(2)![0]).toBe(0);
    expect(idle(1)).toEqual(Array(16).fill(1000));

    mixer.setThinking(false);
    const fading = idle(1)!;
    expect(fading[0]).toBe(1000);
    expect(fading[15]!).toBeLessThan(250);
    expect(idle(1)).toBeNull();
  });

  it("IP-C3: plays a one-shot cue in an idle frame with thinking ducked under it", () => {
    const thinking = Int16Array.from({ length: 2000 }, (_, i) => (i % 2 === 0 ? 800 : -800));
    const cue = Int16Array.from({ length: 160 }, (_, i) => Math.round(6000 * Math.sin((2 * Math.PI * i) / 160)));
    const { mixer, idle } = createMixer({ thinking: source(thinking), cues: { mm_hmm: source(cue) } });
    mixer.setThinking(true);
    expect(mixer.queueCue("mm_hmm")).toBe(true);

    const samples = idle(10)!;
    expect(samples.some((s) => Math.abs(s) > 1000)).toBe(true);
    expect(samples.every((s) => s <= 32767 && s >= -32768)).toBe(true);
    expect(mixer.queueCue("missing")).toBe(false);
  });

  it("IP-C3: thinking loop continues before and after a one-shot cue", () => {
    const { mixer, idle } = createMixer({ thinking: source(ramp(1000)), cues: { mm_hmm: source(constant(5000, 32)) } });
    mixer.setThinking(true);
    expect(idle(1)![0]).toBe(0);
    mixer.queueCue("mm_hmm");
    idle(1);
    mixer.setThinking(true);
    expect(idle(1)![0]).toBeGreaterThan(0);
  });

  it("IP-C3: resolves cues from config bytes without filesystem access", () => {
    const { mixer, idle } = createMixer({ cues: { mm_hmm: source(constant(1200, 80), 0.8) } });
    expect(mixer.hasCue("mm_hmm")).toBe(true);
    expect(mixer.queueCue("mm_hmm")).toBe(true);
    expect(idle(5)!.some((s) => s !== 0)).toBe(true);
  });

  it("repeats a recording without a jump where its end meets its start", () => {
    const { idle } = createMixer({ ambient: source(ramp(16000)) });
    const twoRounds = idle(2000)!;
    const steps = twoRounds.slice(1).map((sample, i) => Math.abs(sample - twoRounds[i]!));
    expect(Math.max(...steps)).toBeLessThan(50);
  });

  it("lowers and restores the room gradually around speech", () => {
    const { mix, idle } = createMixer({ ambient: source(constant(10_000)), duckWhileSpeaking: 0.5, fadeMs: 1 });
    idle(1000);
    const down = mix(Array(16_000).fill(0));
    const up = idle(3000)!;
    expect(down.at(-1)).toBeCloseTo(5000, -2);
    expect(up.at(-1)).toBeCloseTo(10_000, -2);
    for (const samples of [down, up]) {
      expect(Math.max(...samples.slice(1).map((sample, i) => Math.abs(sample - samples[i]!)))).toBeLessThan(20);
    }
  });

  it("raises the room to match a louder voice", () => {
    const loudness = (voiceLevel: number): number => {
      const { mix, idle } = createMixer({ ambient: source(constant(100)), followVoiceLevel: true });
      mix(Array(16_000).fill(voiceLevel));
      return idle(1)![0]!;
    };
    expect(loudness(2000)).toBe(100);
    expect(loudness(6000)).toBe(300);
  });

  it("gives the voice a short echo of the room that dies away", () => {
    const { mix } = createMixer({ voiceRoom: 0.1 });
    const click = mix([20_000, ...Array(7999).fill(0)]);
    const energy = (fromMs: number, toMs: number): number =>
      Math.sqrt(click.slice(fromMs * 16, toMs * 16).reduce((sum, sample) => sum + sample * sample, 0));
    expect(click[0]).toBe(20_000);
    expect(energy(5, 200) / 20_000).toBeCloseTo(0.1, 1);
    expect(energy(100, 200)).toBeLessThan(energy(5, 100) / 5);
    expect(energy(200, 500)).toBe(0);
  });

  it("keeps the ready-made office well under the voice", () => {
    const { mixer, idle } = createMixer(officeBackground());
    const rms = (samples: number[]): number => Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);
    const room = rms(idle(5000)!);
    mixer.setThinking(true);
    const typing = rms(idle(5000)!);
    expect(room).toBeGreaterThan(100);
    expect(room).toBeLessThan(200);
    expect(typing).toBeGreaterThan(room);
    expect(typing).toBeLessThan(300);
  });
});
