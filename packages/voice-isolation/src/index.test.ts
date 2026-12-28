import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AudioFrameView } from "@kuralle-syrinx/core";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "@kuralle-syrinx/core/audio";
import { VoiceIsolation } from "./index.js";

const SECOND = 16_000;
const WAV_HEADER_BYTES = 44;

function speech(name: string): Int16Array {
  const file = new URL(`../../../examples/02-hello-voice-headless/test/fixtures/${name}.wav`, import.meta.url);
  return pcm16BytesToSamples(readFileSync(file).subarray(WAV_HEADER_BYTES));
}

const caller = speech("university-support-add-drop").subarray(0, 3 * SECOND);
const someoneElse = speech("university-cs-masters-deadline").subarray(0, 2 * SECOND);

function frameOf(samples: Int16Array): AudioFrameView {
  return {
    bytes: pcm16SamplesToBytes(samples),
    sampleRateHz: SECOND,
    encoding: "pcm_s16le",
    channels: 1,
    seq: 1,
    turnEpoch: 0,
    contextId: "turn",
    timestampMs: 0,
  };
}

function send(isolation: VoiceIsolation, samples: Int16Array): Int16Array {
  return pcm16BytesToSamples(isolation.process(frameOf(samples)).bytes);
}

function call(isolation: VoiceIsolation, line: Int16Array, frameSamples = 320): Int16Array {
  const heard = new Int16Array(line.length);
  for (let at = 0; at < line.length; at += frameSamples) {
    heard.set(send(isolation, line.subarray(at, at + frameSamples)), at);
  }
  return heard;
}

function acrossTheRoom(voice: Int16Array): Int16Array {
  let seed = 1;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const echoes = Array.from({ length: 100 }, () => {
    const delay = Math.floor(random() * 0.3 * SECOND);
    return { delay, gain: (random() - 0.5) * 0.3 * 10 ** (-delay / 1_600) };
  });
  return voice.map((v, i) => {
    let sum = v * 0.05;
    for (const { delay, gain } of echoes) sum += gain * (voice[i - delay] ?? 0);
    return sum;
  });
}

function level(samples: Int16Array): number {
  const power = samples.reduce((sum, v) => sum + (v / 32768) ** 2, 0) / samples.length;
  return 10 * Math.log10(power + 1e-12);
}

function loudness(samples: Int16Array): number[] {
  return Array.from({ length: Math.floor(samples.length / 320) }, (_, i) =>
    Math.sqrt(samples.subarray(i * 320, (i + 1) * 320).reduce((sum, v) => sum + v * v, 0)),
  );
}

function correlation(a: number[], b: number[]): number {
  const mean = (v: number[]) => v.reduce((sum, x) => sum + x, 0) / v.length;
  const [ma, mb] = [mean(a), mean(b)];
  const product = (x: number[], mx: number, y: number[], my: number) =>
    x.reduce((sum, v, i) => sum + (v - mx) * (y[i]! - my), 0);
  return product(a, ma, b, mb) / Math.sqrt(product(a, ma, a, ma) * product(b, mb, b, mb));
}

describe("VoiceIsolation", { timeout: 20_000 }, () => {
  it("keeps the caller and removes someone else in the room", () => {
    const isolation = new VoiceIsolation();
    const background = acrossTheRoom(someoneElse);
    const spoken = call(isolation, caller);
    const behind = call(isolation, background);
    isolation.close();

    expect(level(background)).toBeGreaterThan(-45);
    expect(level(spoken)).toBeGreaterThan(-26);
    expect(level(behind.subarray(SECOND / 2))).toBeLessThan(-60);
  });

  it.each([160, 320, 341, 512, 4_000])("returns as much audio as it was given in frames of %i samples", (samples) => {
    const isolation = new VoiceIsolation();
    const line = caller.subarray(0, 16_000);
    const sizes: number[] = [];
    for (let at = 0; at < line.length; at += samples) {
      sizes.push(send(isolation, line.subarray(at, at + samples)).length - line.subarray(at, at + samples).length);
    }
    isolation.close();
    expect(new Set(sizes)).toEqual(new Set([0]));
  });

  it("delays the caller by 44 ms with 20 ms frames", () => {
    const isolation = new VoiceIsolation();
    const spoken = call(isolation, caller);
    isolation.close();
    const delays = [0, 352, 704, 1_056, 1_408];
    const matches = delays.map((delay) =>
      correlation(loudness(caller.subarray(0, -2_000)), loudness(spoken.subarray(delay, delay + caller.length - 2_000))),
    );
    expect(delays[matches.indexOf(Math.max(...matches))]).toBe(704);
  });

  it("keeps calls apart", () => {
    const line = caller.subarray(0, SECOND);
    const alone = new VoiceIsolation();
    const expected = call(alone, line);
    alone.close();

    const [one, other] = [new VoiceIsolation(), new VoiceIsolation()];
    const heard = new Int16Array(line.length);
    for (let at = 0; at < line.length; at += 320) {
      heard.set(send(one, line.subarray(at, at + 320)), at);
      send(other, someoneElse.subarray(at, at + 320));
    }
    one.close();
    other.close();
    expect(heard).toEqual(expected);
  });
});
