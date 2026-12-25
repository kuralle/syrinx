import { describe, expect, it } from "vitest";

import type { SocketData } from "./index.js";
import { createConnection, delay, FakeWebSocket } from "./test-helpers.js";
import { wrapWebSocket } from "./web-socket.js";

describe("WebSocketConnection over the standard WebSocket (Workers/browser)", () => {
  it("connects, delivers text + binary, and keepalives with an app message (no ping)", async () => {
    const fake = new FakeWebSocket();
    const received: Array<{ data: SocketData; isBinary: boolean }> = [];
    const conn = createConnection({
      socketFactory: () => wrapWebSocket(fake),
      keepAliveIntervalMs: 20,
      keepAliveMessage: () => JSON.stringify({ type: "KeepAlive" }),
      onMessage: (data, isBinary) => received.push({ data, isBinary }),
    });
    const connected = conn.connect();
    fake.fireOpen();
    await connected;
    expect(conn.isReady).toBe(true);

    fake.fire("message", { data: "hello-text" });
    fake.fire("message", { data: new Uint8Array([1, 2, 3]).buffer });
    await delay(60);

    expect(received).toEqual([
      { data: "hello-text", isBinary: false },
      { data: new Uint8Array([1, 2, 3]), isBinary: true },
    ]);
    expect(fake.sent).toContain(JSON.stringify({ type: "KeepAlive" }));

    await conn.close();
    expect(fake.readyState).toBe(3);
  });

  it("verify fails when livenessProbe gets no reply and reconnect continues", async () => {
    const fakes: FakeWebSocket[] = [];
    let probeCalls = 0;
    let reconnecting = 0;
    const conn = createConnection({
      socketFactory: () => {
        const fake = new FakeWebSocket();
        fakes.push(fake);
        queueMicrotask(() => fake.fireOpen());
        return wrapWebSocket(fake);
      },
      minStableMs: 0,
      connectTimeoutMs: 500,
      livenessProbe: async () => {
        probeCalls += 1;
        await delay(20);
        return false;
      },
      onReconnecting: () => {
        reconnecting += 1;
      },
    });
    await conn.connect();
    expect(conn.isReady).toBe(true);

    fakes[0]!.close();
    await delay(500);

    expect(probeCalls).toBeGreaterThanOrEqual(1);
    expect(reconnecting).toBeGreaterThanOrEqual(1);
  });
});

describe("wrapWebSocket skip-open (workerd fetch-upgrade)", () => {
  it("invokes onOpen via microtask when the socket is already open", async () => {
    let opened = false;
    wrapWebSocket(new FakeWebSocket(1)).onOpen(() => {
      opened = true;
    });

    expect(opened).toBe(false);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(opened).toBe(true);
  });
});
