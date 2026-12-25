import { describe, expect, it } from "vitest";
import type { WebSocketConnection } from "./index.js";
import { createConnection, delay, FakeWebSocket } from "./test-helpers.js";
import { wrapWebSocket } from "./web-socket.js";

describe("ensureReady during a reconnect", () => {
  it("resolves only once send() is accepted, after the provider config frame", async () => {
    const sockets: FakeWebSocket[] = [];
    const conn: WebSocketConnection = createConnection({
      socketFactory: () => {
        const fake = new FakeWebSocket();
        sockets.push(fake);
        setTimeout(() => fake.fireOpen(), 0);
        const verify = async (): Promise<boolean> => {
          await delay(10);
          return fake.readyState === 1;
        };
        return Object.assign(wrapWebSocket(fake), { verify });
      },
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
      onReadyBeforeReplay: () => conn.send("config"),
    });
    await conn.connect();

    conn.reset();
    await conn.ensureReady();
    conn.send("audio");

    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets.at(-1)?.sent).toEqual(["config", "audio"]);
  });
});
