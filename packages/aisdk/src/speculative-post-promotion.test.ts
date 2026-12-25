import { describe, expect, it } from "vitest";
import { finish, openBridge, pause, textDelta } from "./__tests__/test-helpers.js";

describe("S1 repro — post-promotion streaming", () => {
  it("a delta streamed AFTER a mid-stream promotion must still reach the bus", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = await openBridge(
      async function* () {
        yield textDelta("first ");
        await gate;
        yield textDelta("second");
        yield finish("stop");
      },
      { speculative: true },
    );

    t.interim("turn-1", "hello there");
    await pause(50);
    t.complete("turn-1", "hello there");
    await pause(20);
    release();

    await t.seen("llm.done");
    await t.close();
    expect(t.of("llm.delta").map((packet) => packet.text)).toContain("second");
  });
});
