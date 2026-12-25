import type { ManagedSocket, SocketData, SocketFactory } from "@kuralle-syrinx/ws";

import type { RealtimeAdapter, RealtimeEvent } from "../realtime-adapter.js";

export const OPENAI_URL = "wss://example.test/realtime?model=gpt-realtime-2";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const CONSULT_TOOL = {
  name: "consult_knowledge",
  description: "Answer knowledge questions.",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
};

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("Timed out waiting for condition");
}

export function pcmFromSamples(samples: readonly number[]): Uint8Array {
  return new Uint8Array(Int16Array.from(samples).buffer);
}

export function frameSizedPcm24k(): Uint8Array {
  return pcmFromSamples(Array.from({ length: 960 }, (_, i) => i));
}

export function recordEvents(source: AsyncIterable<RealtimeEvent>) {
  const events: RealtimeEvent[] = [];
  const recording = { events, ended: false, end: Promise.resolve() };
  recording.end = (async () => {
    for await (const event of source) events.push(event);
    recording.ended = true;
  })();
  return recording;
}

export function createMockSocket() {
  const sent: Array<Record<string, unknown>> = [];
  let connects = 0;
  let open = false;
  let onMessage: ((data: SocketData, isBinary: boolean) => void) | undefined;
  let onClose: ((code: number, reason: string) => void) | undefined;

  const inject = (...messages: Array<Record<string, unknown>>): void => {
    for (const message of messages) onMessage?.(JSON.stringify(message), false);
  };

  const factory: SocketFactory = () => {
    connects += 1;
    open = false;
    const socket: ManagedSocket = {
      get isOpen() {
        return open;
      },
      send: (data) => {
        const frame = JSON.parse(data as string) as Record<string, unknown>;
        sent.push(frame);
        if (frame["type"] === "session.update") queueMicrotask(() => inject({ type: "session.updated" }));
      },
      keepAlivePing: () => {},
      verify: async () => true,
      dispose: () => {},
      onOpen: (handler) => {
        queueMicrotask(() => {
          open = true;
          handler();
        });
      },
      onMessage: (handler) => {
        onMessage = handler;
      },
      onClose: (handler) => {
        onClose = handler;
      },
      onError: () => {},
    };
    return socket;
  };

  return {
    factory,
    sent,
    sentTypes: () => sent.map((frame) => frame["type"]),
    connectCount: () => connects,
    inject,
    drop: () => {
      open = false;
      onClose?.(1006, "dropped");
    },
  };
}

export function trackedAbortSignal(): { signal: AbortSignal; listenerCount: () => number } {
  const { signal } = new AbortController();
  const listeners = new Set<unknown>();
  const { addEventListener, removeEventListener } = signal;
  signal.addEventListener = (...args: Parameters<AbortSignal["addEventListener"]>) => {
    listeners.add(args[1]);
    addEventListener.apply(signal, args);
  };
  signal.removeEventListener = (...args: Parameters<AbortSignal["removeEventListener"]>) => {
    listeners.delete(args[1]);
    removeEventListener.apply(signal, args);
  };
  return { signal, listenerCount: () => listeners.size };
}

export async function openOverMockSocket(create: (socketFactory: SocketFactory) => RealtimeAdapter,
  signal: AbortSignal = new AbortController().signal,
) {
  const mock = createMockSocket();
  const adapter = create(mock.factory);
  const { events } = recordEvents(adapter.events);
  await adapter.open(signal);
  return { adapter, events, mock };
}
