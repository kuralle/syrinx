import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { FakeAudioContext } from "@/test/test-helpers";

import { useSyrinxSession } from "./useSyrinxSession";

const SLOW = { timeout: 10_000 };
const cleanups: (() => void | Promise<void>)[] = [];

async function httpServer(handler?: RequestListener): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

const closed = (server: Server | WebSocketServer) => new Promise<void>((resolve) => server.close(() => resolve()));

async function deadPort(): Promise<number> {
  const { server, port } = await httpServer();
  await closed(server);
  return port;
}

async function rejectingPort(): Promise<number> {
  const { server, port } = await httpServer((_req, res) => {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  cleanups.push(() => closed(server));
  return port;
}

async function voicePort(onConnection: (socket: WebSocket) => void): Promise<number> {
  const { server, port } = await httpServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", onConnection);
  cleanups.push(() => closed(server), () => closed(wss));
  return port;
}

beforeEach(() => {
  vi.stubGlobal("AudioContext", FakeAudioContext);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connectTo(port: number, path = "/ws") {
  const url = `ws://127.0.0.1:${String(port)}${path}`;
  const { result } = renderHook(() => useSyrinxSession(url));
  cleanups.push(() => act(() => result.current.disconnect()));
  act(() => result.current.setMode("text"));
  await act(async () => {
    await result.current.connect();
  });
  return { result, url };
}

describe("useSyrinxSession — naming a connection failure against a stub server", () => {
  it.each([
    ["a dead port refused, not an error", deadPort, "/ws", "refused"],
    ["a live server on the wrong path upgrade-rejected", rejectingPort, "/wrong-path", "upgrade-rejected"],
  ])("calls %s", async (_case, openPort, path, kind) => {
    const { result, url } = await connectTo(await openPort(), path);

    await waitFor(() => expect(result.current.failure).toBeDefined(), SLOW);
    expect(result.current.failure).toMatchObject({ kind, wsUrl: url });
  }, 15_000);

  it("calls a socket that opens then dies agent-init-failed, and keeps the reason", async () => {
    const reason = { component: "session", category: "initialization", message: "DEEPGRAM_API_KEY is not set" };
    const port = await voicePort((socket) => {
      socket.send(JSON.stringify({ type: "error", ...reason }));
      socket.close(1011, "session failed to start");
    });
    const { result } = await connectTo(port);

    await waitFor(() => expect(result.current.failure).toBeDefined(), SLOW);
    expect(result.current.failure?.kind).toBe("agent-init-failed");
    expect(result.current.failure?.serverError).toEqual(reason);
  }, 15_000);

  it("treats a dropped ready session as a drop, not a failed connection", async () => {
    const audio = { inputSampleRateHz: 16000, outputSampleRateHz: 24000, encoding: "pcm_s16le", channels: 1 };
    const port = await voicePort((socket) => {
      socket.send(JSON.stringify({ type: "ready", sessionId: "s1", resumeWindowMs: 60_000, audio }));
      setTimeout(() => socket.close(1001, "going away"), 50);
    });
    const { result } = await connectTo(port);

    await waitFor(() => expect(result.current.sessionId).toBe("s1"), SLOW);
    await waitFor(() => expect(result.current.disconnectedAtMs).toBeDefined(), SLOW);
    expect(result.current.failure).toBeUndefined();
    expect(result.current.record.config.resumeWindowMs).toBe(60_000);
  }, 15_000);
});
