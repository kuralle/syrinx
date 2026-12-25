import { describe, expect, it } from "vitest";
import { InitializationError, runInitChain, type InitStep } from "./init-chain.js";
import { InitStage, type VoicePacket } from "./packets.js";
import type { PipelineBus } from "./pipeline-bus.js";

function recordingBus(): { bus: PipelineBus; packets: Array<VoicePacket & { component?: string; name?: string }> } {
  const packets: Array<VoicePacket & { component?: string; name?: string }> = [];
  const bus = {
    push(_route: unknown, pkt: VoicePacket) {
      packets.push(pkt);
    },
  } as unknown as PipelineBus;
  return { bus, packets };
}

function gatedStep(name: string, stage: InitStage, log: string[]) {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const gate = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const step: InitStep = {
    name,
    stage,
    run: async () => {
      log.push(`start:${name}`);
      await gate;
      log.push(`ready:${name}`);
    },
    cleanup: async () => {
      log.push(`cleanup:${name}`);
    },
  };
  return { step, resolve, reject };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("runInitChain", () => {
  it("initializes independent stages concurrently and behavior only after all of them", async () => {
    const log: string[] = [];
    const stt = gatedStep("stt", InitStage.STT, log);
    const tts = gatedStep("tts", InitStage.TTS, log);
    const behavior = gatedStep("idle_timeout", InitStage.Behavior, log);
    behavior.resolve();
    const { bus, packets } = recordingBus();

    const running = runInitChain(bus, [stt.step, tts.step, behavior.step]);
    await settle();
    expect(log).toEqual(["start:stt", "start:tts"]);

    tts.resolve();
    await settle();
    expect(log).not.toContain("start:idle_timeout");

    stt.resolve();
    await running;

    expect(log).toEqual([
      "start:stt",
      "start:tts",
      "ready:tts",
      "ready:stt",
      "start:idle_timeout",
      "ready:idle_timeout",
    ]);
    expect(packets.map((p) => [p.kind, p.component])).toEqual([
      ["init.step_completed", "tts"],
      ["init.step_completed", "stt"],
      ["init.step_completed", "idle_timeout"],
      ["init.completed", undefined],
    ]);
  });

  it("waits for in-flight steps, then tears down every succeeded step in reverse order", async () => {
    const log: string[] = [];
    const recorder = gatedStep("recorder", InitStage.Recorder, log);
    const stt = gatedStep("stt", InitStage.STT, log);
    const tts = gatedStep("tts", InitStage.TTS, log);
    const behavior = gatedStep("idle_timeout", InitStage.Behavior, log);
    const { bus, packets } = recordingBus();

    const running = runInitChain(bus, [recorder.step, stt.step, tts.step, behavior.step]);
    const outcome = running.then(
      () => null,
      (err: unknown) => err,
    );
    recorder.resolve();
    stt.reject(new Error("bad key"));
    await settle();
    expect(log.filter((entry) => entry.startsWith("cleanup:"))).toEqual([]);

    tts.resolve();
    const error = await outcome;

    expect(error).toBeInstanceOf(InitializationError);
    expect((error as InitializationError).message).toContain("stt/stt");
    expect(log.filter((entry) => entry.startsWith("cleanup:"))).toEqual(["cleanup:tts", "cleanup:recorder"]);
    expect(log).not.toContain("start:idle_timeout");
    expect(packets.filter((p) => p.kind === "init.failed").map((p) => p.component)).toEqual(["stt"]);
    expect(packets.some((p) => p.kind === "init.completed")).toBe(false);
  });

  it("reports a failing cleanup and keeps tearing the rest down", async () => {
    const log: string[] = [];
    const first = gatedStep("recorder", InitStage.Recorder, log);
    const broken: InitStep = {
      name: "stt",
      stage: InitStage.STT,
      run: async () => {},
      cleanup: async () => {
        throw new Error("close failed");
      },
    };
    const failing: InitStep = {
      name: "tts",
      stage: InitStage.TTS,
      run: () => {
        throw new Error("boom");
      },
    };
    first.resolve();
    const { bus, packets } = recordingBus();

    await expect(runInitChain(bus, [first.step, broken, failing])).rejects.toThrow("tts/tts");

    expect(log).toContain("cleanup:recorder");
    expect(packets.filter((p) => p.name === "init.cleanup_failed")).toHaveLength(1);
  });
});
