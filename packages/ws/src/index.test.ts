import { describe, expect, it } from "vitest";

import type { ManagedSocket, WebSocketConnectionOptions } from "./index.js";
import { createNodeWsSocket } from "./node.js";
import { createConnection, createServer, delay, FakeWebSocket, silentSocket, stopServer, waitFor } from "./test-helpers.js";
import { wrapWebSocket } from "./web-socket.js";

function observedConnection(url: string, options: Partial<WebSocketConnectionOptions> = {}) {
  const seen = { reconnecting: 0, reconnected: 0, unrecoverable: [] as Error[] };
  const conn = createConnection({
    url: () => url,
    socketFactory: createNodeWsSocket,
    onReconnecting: () => {
      seen.reconnecting += 1;
    },
    onReconnected: () => {
      seen.reconnected += 1;
    },
    onUnrecoverable: (err) => {
      seen.unrecoverable.push(err);
    },
    ...options,
  });
  return { conn, seen };
}

describe("WebSocketConnection", () => {
  it("delivers messages and holds the socket open with a KeepAlive", async () => {
    const keepAlive = JSON.stringify({ type: "KeepAlive" });
    const serverReceived: string[] = [];
    const { url } = await createServer((socket) => {
      socket.on("message", (data, isBinary) => {
        if (!isBinary) serverReceived.push(data.toString());
      });
      socket.send("hello-from-server");
    });
    const messages: string[] = [];
    const { conn } = observedConnection(url, {
      keepAliveIntervalMs: 30,
      keepAliveMessage: () => keepAlive,
      onMessage: (data, isBinary) => {
        if (!isBinary) messages.push(data.toString());
      },
    });
    await conn.connect();
    await waitFor(() => messages.includes("hello-from-server"));
    await waitFor(() => serverReceived.filter((message) => message === keepAlive).length >= 2);
  });

  it("sends no KeepAlive while it is sending other messages", async () => {
    const received: string[] = [];
    const { url } = await createServer((socket) => {
      socket.on("message", (data) => received.push(data.toString()));
    });
    const { conn } = observedConnection(url, { keepAliveIntervalMs: 100, keepAliveMessage: () => "keep-alive" });
    await conn.connect();
    const talking = setInterval(() => conn.send("audio"), 10);
    await waitFor(() => received.length >= 30);
    clearInterval(talking);
    expect(received).not.toContain("keep-alive");
    await waitFor(() => received.includes("keep-alive"));
  });

  it("reconnects with verification after the server drops the socket", async () => {
    let connections = 0;
    const { url } = await createServer((socket) => {
      connections += 1;
      if (connections === 1) setTimeout(() => socket.close(1011, "transient"), 20);
    });
    const { conn, seen } = observedConnection(url, { minStableMs: 0 });
    await conn.connect();
    await waitFor(() => seen.reconnected >= 1);

    expect(seen.reconnecting).toBeGreaterThanOrEqual(1);
    expect(seen.reconnected).toBe(1);
    expect(connections).toBeGreaterThanOrEqual(2);
    expect(conn.isReady).toBe(true);
    conn.send("after-reconnect");
  });

  it("gives up and reports unrecoverable when the server stays down", async () => {
    const { url, server } = await createServer();
    const { conn, seen } = observedConnection(url, { maxReconnectAttempts: 2, minStableMs: 0 });
    await conn.connect();
    expect(conn.isReady).toBe(true);
    await stopServer(server);
    await waitFor(() => seen.unrecoverable.length > 0, 3000);

    expect(seen.unrecoverable[0]).toBeInstanceOf(Error);
    expect(seen.unrecoverable[0]!.message).toContain("failed to reconnect");
  });

  it("leaves nothing running when the first connection is refused", async () => {
    const { url, server } = await createServer();
    await stopServer(server);
    const lost: Error[] = [];
    const { conn, seen } = observedConnection(url, { onConnectionLost: (err) => lost.push(err) });
    await expect(conn.connect()).rejects.toThrow();
    await delay(100);
    expect(seen.reconnecting).toBe(0);
    expect(lost).toEqual([]);
  });

  it("rejects connect when disposed before the socket opens", async () => {
    const conn = createConnection({ socketFactory: silentSocket });
    const connectPromise = conn.connect();
    await delay(10);
    await conn.close();

    await expect(connectPromise).rejects.toThrow(/disposed/i);
  });

  it("stops reconnecting when the socket keeps dying right after connecting", async () => {
    const { url } = await createServer((socket) => {
      setTimeout(() => socket.close(1011, "flap"), 15);
    });
    const { conn, seen } = observedConnection(url, { minStableMs: 200, maxQuickFailures: 2 });
    await conn.connect();
    await waitFor(() => seen.unrecoverable.length > 0, 3000);

    expect(seen.unrecoverable[0]!.message).toContain("check credentials or provider policy");
    expect(seen.reconnected).toBeLessThanOrEqual(3);
  });

  it.each([
    ["the socket factory never resolves", () => new Promise<ManagedSocket>(() => {})],
    ["the socket fires no event after construction", silentSocket],
  ])("rejects openSocket when %s", async (_name, socketFactory) => {
    const connectTimeoutMs = 50;
    const conn = createConnection({ socketFactory, connectTimeoutMs });
    const startedAt = Date.now();
    await expect(conn.connect()).rejects.toThrow(/connect timeout/i);
    expect(Date.now() - startedAt).toBeLessThan(connectTimeoutMs + 100);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(connectTimeoutMs - 10);
  });

  it("reconnects after openSocket times out on a silent socket during tryReconnect", async () => {
    const fakes: FakeWebSocket[] = [];
    let factoryCalls = 0;
    let reconnected = 0;
    const conn = createConnection({
      socketFactory: () => {
        factoryCalls += 1;
        if (factoryCalls === 2) return silentSocket();
        const fake = new FakeWebSocket(1);
        fakes.push(fake);
        return wrapWebSocket(fake);
      },
      connectTimeoutMs: 40,
      retry: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 10 },
      minStableMs: 0,
      onReconnected: () => {
        reconnected += 1;
      },
    });
    await conn.connect();
    expect(factoryCalls).toBe(1);

    fakes[0]!.drop();
    await waitFor(() => reconnected >= 1, 5000);
    expect(factoryCalls).toBeGreaterThanOrEqual(3);
  });

  it("gives up after maxReconnectDurationMs when the link keeps flapping", async () => {
    const minStableMs = 30;
    const maxReconnectDurationMs = 200;
    const { url } = await createServer((socket) => {
      setTimeout(() => socket.close(1011, "flap"), minStableMs + 1);
    });
    const { conn, seen } = observedConnection(url, {
      retry: { maxAttempts: 50, baseDelayMs: 5, maxDelayMs: 10 },
      minStableMs,
      maxQuickFailures: 100,
      maxReconnectDurationMs,
      maxReconnectAttempts: 50,
    });
    await conn.connect();
    await waitFor(() => seen.unrecoverable.length > 0, 5000);

    expect(seen.unrecoverable[0]!.message).toContain(String(maxReconnectDurationMs));
    expect(seen.reconnected).toBeGreaterThanOrEqual(1);
  });
});
