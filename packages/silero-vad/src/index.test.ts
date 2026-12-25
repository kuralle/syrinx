import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PipelineBusImpl, Route, type PluginConfig, type VoicePacket } from "@kuralle-syrinx/core";
import { SileroVADPlugin } from "./index.js";
import { frames, silence, speech } from "./__tests__/signals.js";

type Emitted = VoicePacket & { readonly name?: string; readonly value?: string; readonly category?: string };

const bytes = (frame: Int16Array): Uint8Array => new Uint8Array(frame.buffer);

async function session(config: PluginConfig = {}) {
  const emitted: Emitted[] = [];
  const bus = new PipelineBusImpl({
    onPacket: (_route, packet) => {
      if (packet.kind !== "vad.audio") emitted.push(packet as Emitted);
    },
  });
  void bus.start();
  const plugin = new SileroVADPlugin();
  await plugin.initialize(bus, config);
  return {
    bus,
    plugin,
    emitted,
    hear: (audio: Uint8Array, contextId = "turn-1") =>
      bus.push(Route.Media, { kind: "vad.audio", contextId, timestampMs: 0, audio }),
    count: (kind: string) => emitted.filter((packet) => packet.kind === kind).length,
    metric: (name: string) => emitted.find((packet) => packet.name === name)?.value,
  };
}

describe("SileroVADPlugin", () => {
  it("reports one utterance with ordered start, activity and end", async () => {
    const vad = await session();
    for (const frame of [...frames(6, silence), ...frames(30, speech()), ...frames(30, silence)]) vad.hear(bytes(frame));

    const lifecycle = vad.emitted.map((packet) => packet.kind).filter((kind) => kind.startsWith("vad."));
    expect(lifecycle[0]).toBe("vad.speech_started");
    expect(lifecycle.at(-1)).toBe("vad.speech_ended");
    expect(vad.count("vad.speech_started")).toBe(1);
    expect(vad.count("vad.speech_ended")).toBe(1);
    expect(vad.count("vad.speech_activity")).toBeGreaterThan(5);
    expect(vad.metric("vad.start_delay_ms")).toBe("32");
    expect(vad.metric("vad.stop_hangover_ms")).toBe("288");
    expect(vad.emitted.every((packet) => packet.contextId === "turn-1")).toBe(true);
  });

  it("stays quiet on silence", async () => {
    const vad = await session();
    for (const frame of frames(40, silence)) vad.hear(bytes(frame));
    expect(vad.emitted).toEqual([]);
  });

  it("decides synchronously, before the push that carried the frame returns", async () => {
    const vad = await session();
    const heardAt = frames(20, speech()).findIndex((frame) => {
      vad.hear(bytes(frame));
      return vad.count("vad.speech_started") === 1;
    });
    expect(heardAt).toBeGreaterThanOrEqual(0);
  });

  it("detects the same speech from 20 ms chunks at an odd byte offset", async () => {
    const vad = await session();
    const audio = new Uint8Array([...frames(30, speech()), ...frames(30, silence)].flatMap((frame) => [...bytes(frame)]));
    for (let start = 0; start < audio.length; start += 640) {
      const chunk = audio.subarray(start, start + 640);
      const backing = new Uint8Array(chunk.length + 1);
      backing.set(chunk, 1);
      vad.hear(backing.subarray(1));
    }
    expect(vad.count("vad.speech_started")).toBe(1);
    expect(vad.count("vad.speech_ended")).toBe(1);
    expect(vad.count("vad.error")).toBe(0);
  });

  it("reports malformed PCM and keeps working", async () => {
    const vad = await session();
    vad.hear(new Uint8Array(3), "bad");
    expect(vad.emitted).toMatchObject([{ kind: "vad.error", contextId: "bad", category: "invalid_input" }]);
    for (const frame of frames(20, speech())) vad.hear(bytes(frame));
    expect(vad.count("vad.speech_started")).toBe(1);
  });

  it("stops listening once closed", async () => {
    const vad = await session();
    await vad.plugin.close();
    for (const frame of frames(20, speech())) vad.hear(bytes(frame));
    await vad.plugin.processAudio(bytes(frames(1, speech())[0]!), "turn-1");
    expect(vad.emitted).toEqual([]);
  });

  it("refuses a sample rate the model was not trained for", async () => {
    await expect(session({ sample_rate: 8000 })).rejects.toThrow("16 kHz");
  });

  it("refuses a wasm_module that is not a compiled module", async () => {
    await expect(session({ wasm_module: "not a module" })).rejects.toThrow(TypeError);
  });

  describe("model state resets", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(0);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("resets during prolonged speech and says so", async () => {
      const vad = await session();
      const talking = frames(36, speech());
      for (const frame of talking.slice(0, 20)) vad.hear(bytes(frame));
      expect(vad.count("vad.speech_started")).toBe(1);
      expect(vad.metric("vad.state_reset_in_speech")).toBeUndefined();
      vi.setSystemTime(13_000);
      for (const frame of talking.slice(20)) vad.hear(bytes(frame));
      expect(vad.metric("vad.state_reset_in_speech")).toBe("1");
    });
  });
});
