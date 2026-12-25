import { afterEach, describe, expect, it, vi } from "vitest";

import { createConnection, FakeWebSocket } from "./test-helpers.js";
import { createWorkersSocket } from "./workers.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createWorkersSocket (Cloudflare fetch-upgrade)", () => {
  it("upgrades with auth headers and connects an already-open socket", async () => {
    const accept = vi.fn();
    const fake = Object.assign(new FakeWebSocket(1), { accept });
    const fetchMock = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => ({
      status: 101,
      webSocket: fake,
    }));
    vi.stubGlobal("fetch", fetchMock);

    const received: unknown[] = [];
    const conn = createConnection({
      url: () => "wss://api.deepgram.com/v1/listen",
      headers: { Authorization: "Token secret-key" },
      socketFactory: createWorkersSocket,
      onMessage: (data) => received.push(data),
    });
    await conn.connect();
    expect(conn.isReady).toBe(true);
    expect(accept).toHaveBeenCalled();

    const { headers } = fetchMock.mock.calls[0]![1];
    expect(headers["Upgrade"]).toBe("websocket");
    expect(headers["Authorization"]).toBe("Token secret-key");

    fake.fire("message", { data: "{\"type\":\"Results\"}" });
    expect(received).toEqual(["{\"type\":\"Results\"}"]);

    conn.send("audio-frame");
    expect(fake.sent).toContain("audio-frame");
  });
});
