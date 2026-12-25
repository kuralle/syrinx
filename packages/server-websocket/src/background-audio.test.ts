import { describe, expect, it } from "vitest";
import { BackgroundAudioMixer, type BackgroundAudioConfig } from "./background-audio.js";

const T0 = 1_000_000;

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
    mix: (samples: number[], atMs = T0): number[] =>
      samplesOf(mixer.mix(new Uint8Array(Int16Array.from(samples).buffer), 16000, atMs)),
    idle: (durationMs: number, atMs = T0): number[] | null => {
      const frame = mixer.idleFrame(durationMs, 16000, atMs);
      return frame && samplesOf(frame);
    },
  };
}

describe("BackgroundAudioMixer", () => {
  it("mixes ducked ambient into a TTS chunk and full-gain ambient into idle frames", () => {
    const { mix, idle } = createMixer({ ambient: source(constant(1000), 0.5), duckWhileSpeaking: 0.5 });
    expect(mix([0, 0, 0, 0])).toEqual([250, 250, 250, 250]);
    expect(idle(1, T0 + 10_000)).toEqual(Array(16).fill(500));
  });

  it("suppresses idle frames while speech is still playing out", () => {
    const { mixer, mix, idle } = createMixer({ ambient: { pcm: constant(1000), sampleRateHz: 16000 } });
    mix(Array(160).fill(0));
    expect(mixer.isSpeaking(T0 + 5)).toBe(true);
    expect(idle(20, T0 + 5)).toBeNull();
    expect(mixer.isSpeaking(T0 + 11)).toBe(false);
    expect(idle(20, T0 + 11)).not.toBeNull();
  });

  it("keeps the ambient position continuous across mix and idle frames", () => {
    const { mix, idle } = createMixer({ ambient: source(ramp(1000)), duckWhileSpeaking: 1 });
    expect(mix([0, 0, 0, 0])).toEqual([0, 1, 2, 3]);
    expect(idle(1, T0 + 1000)![0]).toBe(4);
    expect(mix([0, 0], T0 + 2000)).toEqual([20, 21]);
  });

  it.each([
    ["loops the ambient source past its end", source(ramp(4, 1)), Array(10).fill(0), [1, 2, 3, 4, 1, 2, 3, 4, 1, 2]],
    ["resamples sources to the wire rate", source(constant(800, 80), 1, 8000), Array(8).fill(0), Array(8).fill(800)],
    ["clips the sum to int16 range", source(constant(20000, 16)), [30000, -30000], [32767, -10000]],
  ])("%s", (_case, ambient, speech, expected) => {
    expect(createMixer({ ambient, duckWhileSpeaking: 1 }).mix(speech)).toEqual(expected);
  });

  it("plays the thinking loop only while thinking, and restarts it fresh each episode", () => {
    const { mixer, idle } = createMixer({ thinking: source(ramp(100)) });
    expect(idle(1)).toBeNull();
    mixer.setThinking(true);
    expect(idle(1)).toEqual([...ramp(16)]);
    mixer.setThinking(false);
    expect(idle(1)).toBeNull();
    mixer.setThinking(true);
    expect(idle(1)![0]).toBe(0);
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
    expect(idle(1, T0 + 100)).toEqual(Array(16).fill(1000));
  });

  it("fades each thinking episode in from silence and out on stop, then goes silent", () => {
    const { mixer, idle } = createMixer({ thinking: source(constant(1000, 1000)), fadeMs: 1 });
    mixer.setThinking(true);
    expect(idle(2)![0]).toBe(0);
    expect(idle(1, T0 + 100)).toEqual(Array(16).fill(1000));

    mixer.setThinking(false);
    const fading = idle(1, T0 + 200)!;
    expect(fading[0]).toBe(1000);
    expect(fading[15]!).toBeLessThan(250);
    expect(idle(1, T0 + 300)).toBeNull();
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
    idle(1, T0 + 100);
    mixer.setThinking(true);
    expect(idle(1, T0 + 200)![0]).toBeGreaterThan(0);
  });

  it("IP-C3: resolves cues from config bytes without filesystem access", () => {
    const { mixer, idle } = createMixer({ cues: { mm_hmm: source(constant(1200, 80), 0.8) } });
    expect(mixer.hasCue("mm_hmm")).toBe(true);
    expect(mixer.queueCue("mm_hmm")).toBe(true);
    expect(idle(5)!.some((s) => s !== 0)).toBe(true);
  });
});
