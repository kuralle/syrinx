import { describe, expect, it } from "vitest";
import { PipelineBusImpl } from "@kuralle-syrinx/core";
import { PlayoutProgressEmitter } from "./playout-progress.js";
import { sleep } from "./test-helpers.js";
import { collectPackets } from "@kuralle-syrinx/core/testing";

async function playThrough(play: (emitter: PlayoutProgressEmitter) => void) {
  const bus = new PipelineBusImpl();
  const started = collectPackets(bus, "tts.playout_started");
  const progress = collectPackets(bus, "tts.playout_progress");
  const running = bus.start();
  play(new PlayoutProgressEmitter(bus));
  await sleep(5);
  bus.stop();
  await running;
  return { started, progress };
}

describe("PlayoutProgressEmitter", () => {
  it("emits playout_started on the first paced audio frame and throttles progress", async () => {
    const { started, progress } = await playThrough((emitter) => {
      for (const durationMs of [20, 20, 200]) emitter.onFramePlayed("turn-a", durationMs);
    });
    expect(started).toHaveLength(1);
    expect(progress.map((packet) => packet.playedOutMs)).toEqual([240]);
  });

  it("re-emits playout_started after discard resets context tracking", async () => {
    const { started } = await playThrough((emitter) => {
      emitter.onFramePlayed("turn-a", 20);
      emitter.discard("turn-a");
      emitter.onFramePlayed("turn-a", 20);
    });
    expect(started).toHaveLength(2);
  });
});
