import { afterEach, describe, expect, it, vi } from "vitest";

import type { WebSocketEventLike, WebSocketLike } from "@kuralle-syrinx/ws/web";
import { createWorkersSocket } from "@kuralle-syrinx/ws/workers";

import { recordEvents, waitFor } from "./__tests__/test-helpers.js";
import { bytesToBase64, fromOpenAIRealtime } from "./from-openai-realtime.js";

function stubWorkerdFetch() {
  const sent: string[] = [];
  const accept = vi.fn();
  const listeners = new Set<(event: WebSocketEventLike) => void>();
  const webSocket: WebSocketLike & { accept(): void } = {
    readyState: 1,
    binaryType: "arraybuffer",
    accept,
    send: (data) => {
      if (typeof data === "string") sent.push(data);
    },
    close: () => {},
    addEventListener: (type, listener) => {
      if (type === "message") listeners.add(listener);
    },
  };
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => ({ status: 101, webSocket }));
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    accept,
    sent,
    inject: (msg: Record<string, unknown>) => {
      for (const listener of listeners) listener({ data: JSON.stringify(msg) });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Workers seam", () => {
  it("opens via createWorkersSocket fetch-upgrade and round-trips audio events", async () => {
    const workerd = stubWorkerdFetch();
    const adapter = fromOpenAIRealtime({
      apiKey: "workers-test-key",
      socketFactory: createWorkersSocket,
      url: () => "wss://api.openai.com/v1/realtime?model=gpt-realtime-2",
    });
    const { events } = recordEvents(adapter.events);
    const opening = adapter.open(new AbortController().signal);
    await waitFor(() => workerd.sent.length > 0);

    const [url, init] = workerd.fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/realtime?model=gpt-realtime-2");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer workers-test-key", Upgrade: "websocket" });
    expect(workerd.accept).toHaveBeenCalled();
    expect(JSON.parse(workerd.sent[0]!)["type"]).toBe("session.update");

    workerd.inject({ type: "session.updated" });
    await opening;

    const pcm16 = new Uint8Array([9, 10, 11, 12]);
    workerd.inject({ type: "response.created" });
    workerd.inject({ type: "response.output_audio.delta", delta: bytesToBase64(pcm16) });
    await waitFor(() => events.length >= 2);
    expect(events).toEqual([{ type: "response_started" }, { type: "audio", pcm16, sampleRateHz: 24_000 }]);

    await adapter.close();
  });
});
