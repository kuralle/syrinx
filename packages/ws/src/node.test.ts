import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createNodeInboundSocket, createNodeWsSocket } from "./node.js";
import { createServer, delay } from "./test-helpers.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createNodeWsSocket dispose while connecting", () => {
  it("does not raise an unhandled 'error' when disposed mid-handshake", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);
    try {
      const socket = await createNodeWsSocket("ws://10.255.255.1:9999", {});
      socket.dispose();
      await delay(150);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught).toEqual([]);
  });

  it("clears the verify timeout when disposed during verify", async () => {
    const { url } = await createServer();
    const socket = await createNodeWsSocket(url, {});
    await new Promise<void>((resolve) => socket.onOpen(resolve));

    vi.useFakeTimers();
    const verifyPromise = socket.verify(5000);
    socket.dispose();
    await vi.advanceTimersByTimeAsync(6000);
    await expect(verifyPromise).resolves.toBe(false);
  });
});

describe("createNodeInboundSocket close", () => {
  it("terminates the peer after 250 ms when it never completes the closing handshake", async () => {
    let acceptPeer: (ws: WebSocket) => void = () => {};
    const accepted = new Promise<WebSocket>((resolve) => {
      acceptPeer = resolve;
    });
    const { url } = await createServer((ws) => acceptPeer(ws));
    const peer = new WebSocket(url);
    const peerClosed = new Promise<number>((resolve) => peer.on("close", resolve));
    await new Promise((resolve) => peer.on("open", resolve));
    peer.pause();

    const socket = createNodeInboundSocket(await accepted);
    const closeCodes: number[] = [];
    const closed = new Promise<void>((resolve) => {
      socket.onClose((code) => {
        closeCodes.push(code);
        resolve();
      });
    });

    const realSetTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    socket.close(1001, "going away");
    vi.advanceTimersByTime(249);
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    expect(closeCodes).toEqual([]);

    vi.advanceTimersByTime(1);
    await closed;
    expect(closeCodes).toEqual([1006]);

    peer.resume();
    await expect(peerClosed).resolves.toBe(1001);
  });
});
