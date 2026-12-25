import { describe, expect, it } from "vitest";

import type { WebSocketConnection } from "./index.js";
import { createConnection, delay, FakeWebSocket } from "./test-helpers.js";
import { wrapWebSocket } from "./web-socket.js";

const FAST_RETRY = { maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 20 };

describe("WebSocketConnection reconnect replay (VE-06.2)", () => {
  it("send() to a closed socket throws when replay is disabled (default)", async () => {
    const fake = new FakeWebSocket(1);
    const conn = createConnection({ socketFactory: () => wrapWebSocket(fake) });
    await conn.connect();
    fake.readyState = 3;
    expect(() => conn.send("frame")).toThrow(/not open/);
  });

  it("buffers gap frames and replays them in order on reconnect; on-wire frames are not replayed", async () => {
    const fakes: FakeWebSocket[] = [];
    const replayEvents: Array<{ event: string; count: number }> = [];
    const conn = createConnection({
      socketFactory: () => {
        const fake = new FakeWebSocket();
        fakes.push(fake);
        return wrapWebSocket(fake);
      },
      retry: FAST_RETRY,
      replayBufferSize: 10,
      onReplay: (event, count) => replayEvents.push({ event, count }),
    });
    const connected = conn.connect();
    fakes[0]!.fireOpen();
    await connected;

    conn.send("on-wire-1");
    expect(fakes[0]!.sent).toEqual(["on-wire-1"]);

    fakes[0]!.drop();
    conn.send("gap-1");
    conn.send("gap-2");
    await delay(40);
    expect(fakes.length).toBeGreaterThanOrEqual(2);
    fakes.at(-1)!.fireOpen();
    await delay(10);

    expect(fakes.at(-1)!.sent).toEqual(["gap-1", "gap-2"]);
    expect(replayEvents.filter((e) => e.event === "replayed")).toEqual([{ event: "replayed", count: 2 }]);
  });

  it("buffers frames sent during the reconnect verify window until after onReadyBeforeReplay", async () => {
    const sockets: Array<{ fake: FakeWebSocket; resolveVerify?: (alive: boolean) => void }> = [];
    const conn: WebSocketConnection = createConnection({
      socketFactory: () => {
        const held: (typeof sockets)[number] = { fake: new FakeWebSocket() };
        sockets.push(held);
        setTimeout(() => held.fake.fireOpen(), 0);
        return Object.assign(wrapWebSocket(held.fake), {
          supportsFramePing: true,
          verify: () =>
            new Promise<boolean>((resolve) => {
              held.resolveVerify = resolve;
            }),
        });
      },
      retry: FAST_RETRY,
      replayBufferSize: 10,
      onReadyBeforeReplay: () => conn.send("config"),
    });
    await conn.connect();
    expect(sockets[0]!.fake.sent).toEqual(["config"]);

    sockets[0]!.fake.drop();
    await delay(40);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    const second = sockets.at(-1)!;
    expect(second.fake.readyState).toBe(1);
    expect(second.resolveVerify).toBeDefined();

    conn.send("audio-during-verify");
    expect(second.fake.sent).toEqual([]);

    second.resolveVerify!(true);
    await delay(10);
    expect(second.fake.sent).toEqual(["config", "audio-during-verify"]);
  });

  it("bounds the replay buffer, dropping oldest with an overflow signal", async () => {
    const fake = new FakeWebSocket(1);
    const events: string[] = [];
    const conn = createConnection({
      socketFactory: () => wrapWebSocket(fake),
      replayBufferSize: 2,
      onReplay: (event) => events.push(event),
    });
    await conn.connect();
    fake.readyState = 3;
    for (const frame of ["a", "b", "c"]) conn.send(frame);
    expect(events.filter((e) => e === "overflow")).toHaveLength(1);
  });
});
