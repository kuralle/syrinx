import { describe, expect, it } from "vitest";
import type { PipelineBus } from "@kuralle-syrinx/core";
import {
  Pcm16WindowBuffer,
  SileroVadStateMachine,
  WINDOW_SAMPLES_16K,
  readVadTuning,
  windowRms,
} from "./vad-state-machine.js";

function machineWith(config: Record<string, unknown>): { machine: SileroVadStateMachine; kinds: string[] } {
  const kinds: string[] = [];
  const bus = {
    push(_route: unknown, pkt: { kind: string }) {
      kinds.push(pkt.kind);
    },
  } as unknown as PipelineBus;
  return { machine: new SileroVadStateMachine(bus, readVadTuning(config), () => {}), kinds };
}

function pcm16(samples: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, i) => view.setInt16(i * 2, sample, true));
  return bytes;
}

describe("Pcm16WindowBuffer", () => {
  it("yields every sample in order across uneven, wrapping and oversized pushes", () => {
    const buffer = new Pcm16WindowBuffer();
    const sent: number[] = [];
    const received: number[] = [];
    let value = -32768;
    for (const size of [160, 7, 512, 1, 4096, 333, 511, 9000, 2, 1024, 160, 160, 160]) {
      const chunk = Array.from({ length: size }, () => {
        value = value >= 32767 ? -32768 : value + 3;
        return Math.min(32767, value);
      });
      sent.push(...chunk);
      buffer.push(pcm16(chunk));
      for (let window = buffer.next(); window; window = buffer.next()) {
        expect(window).toHaveLength(WINDOW_SAMPLES_16K);
        received.push(...Array.from(window, (s) => Math.round(s * 32768)));
      }
    }
    expect(received).toEqual(sent.slice(0, received.length));
    expect(sent.length - received.length).toBeLessThan(WINDOW_SAMPLES_16K);
  });

  it("decodes PCM that starts at an odd byte offset", () => {
    const backing = new Uint8Array(WINDOW_SAMPLES_16K * 2 + 1);
    backing.set(pcm16(Array.from({ length: WINDOW_SAMPLES_16K }, () => -12345)), 1);
    const buffer = new Pcm16WindowBuffer();
    buffer.push(backing.subarray(1));
    expect(Math.round(buffer.next()![0]! * 32768)).toBe(-12345);
  });

  it("drops buffered samples on clear", () => {
    const buffer = new Pcm16WindowBuffer();
    buffer.push(pcm16(Array.from({ length: 300 }, () => 1)));
    buffer.clear();
    buffer.push(pcm16(Array.from({ length: 300 }, () => 2)));
    expect(buffer.next()).toBeNull();
  });
});

describe("SileroVadStateMachine onset volume smoothing", () => {
  it("starts on model confidence alone when min_volume is not configured", () => {
    const { machine, kinds } = machineWith({});
    machine.observe(0.9, "c", 0);
    expect(kinds).toContain("vad.speech_started");
  });

  it("rejects a lone loud window that smoothing keeps under min_volume", () => {
    const { machine, kinds } = machineWith({ min_volume: 0.05 });
    machine.observe(0.9, "c", 0.1);
    machine.observe(0.9, "c", 0);
    machine.observe(0.9, "c", 0);
    expect(kinds).not.toContain("vad.speech_started");
  });

  it("starts once sustained volume lifts the smoothed level over min_volume", () => {
    const { machine, kinds } = machineWith({ min_volume: 0.05 });
    machine.observe(0.9, "c", 0.1);
    expect(kinds).not.toContain("vad.speech_started");
    machine.observe(0.9, "c", 0.1);
    expect(kinds).toContain("vad.speech_started");
  });

  it("does not end an ongoing utterance because it turned quiet", () => {
    const { machine, kinds } = machineWith({ min_volume: 0.05, volume_smoothing_alpha: 1 });
    machine.observe(0.9, "c", 0.2);
    for (let i = 0; i < 20; i += 1) machine.observe(0.9, "c", 0.001);
    expect(kinds).toContain("vad.speech_started");
    expect(kinds).not.toContain("vad.speech_ended");
  });

  it.each([0, -0.5, 1.5])("rejects volume_smoothing_alpha %s", (alpha) => {
    expect(() => readVadTuning({ volume_smoothing_alpha: alpha })).toThrow("volume_smoothing_alpha");
  });

  it("computes window RMS", () => {
    expect(windowRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 6);
  });
});
