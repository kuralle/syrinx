import { describe, expect, it, vi } from "vitest";
import { VoiceAgentSession } from "@kuralle-syrinx/core";
import { createVoiceWebSocketServer } from "./index.js";
import { InMemorySessionStore, type ManagedSession } from "./session-store.js";
import { TurnMetricsTracker, type BrowserMetricsMessage } from "./turn-metrics.js";
import {
  openBrowserClientAndReadReady,
  setupTransportTestCleanup,
  sleep,
  startLoopbackTransportServer,
  waitForCondition,
} from "./test-helpers.js";
import { pushPacket } from "@kuralle-syrinx/core/testing";

setupTransportTestCleanup();

const ID = "session-a";

function createManagedSession(id = ID): ManagedSession {
  return {
    id,
    session: new VoiceAgentSession({ plugins: {} }),
    currentContextId: "turn-test",
    contextSampleRates: new Map(),
    inputSequence: { lastSequence: null },
    turnMetricsTurns: new Map(),
    closeTimer: null,
    connectionCount: 1,
  };
}

async function leaseSession() {
  const store = new InMemorySessionStore();
  const create = vi.fn(async () => createManagedSession());
  const { managed, resumed } = await store.lease(ID, create);
  return { store, create, managed, resumed, close: vi.spyOn(managed.session, "close") };
}

describe("InMemorySessionStore", () => {
  it("leases a new session when none exists", async () => {
    const { store, create, managed, resumed } = await leaseSession();
    expect(create).toHaveBeenCalledTimes(1);
    expect(resumed).toBe(false);
    expect(managed.id).toBe(ID);
    expect(await store.get(ID)).toBe(managed);
  });

  it("resumes an existing session within the retention window", async () => {
    const { store, create, managed } = await leaseSession();
    managed.connectionCount = 0;
    await store.release(ID, 200);

    const second = await store.lease(ID, create);
    expect(create).toHaveBeenCalledTimes(1);
    expect(second.resumed).toBe(true);
    expect(second.managed).toBe(managed);
    expect(second.managed.connectionCount).toBe(1);
    expect(second.managed.closeTimer).toBeNull();
  });

  it("creates a fresh session after the retention window expires", async () => {
    const { store, create, managed } = await leaseSession();
    managed.connectionCount = 0;
    await store.release(ID, 10);
    await sleep(30);

    const second = await store.lease(ID, create);
    expect(create).toHaveBeenCalledTimes(2);
    expect(second.resumed).toBe(false);
    expect(second.managed.session).not.toBe(managed.session);
    expect(await store.get(ID)).toBe(second.managed);
  });

  it("closes immediately when retainMs is zero", async () => {
    const { store, managed, close } = await leaseSession();
    managed.connectionCount = 0;
    await store.release(ID, 0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await store.get(ID)).toBeNull();
  });

  it("does not release while connections remain active", async () => {
    const { store, managed, close } = await leaseSession();
    await store.release(ID, 10);
    await sleep(30);
    expect(close).not.toHaveBeenCalled();
    expect(await store.get(ID)).toBe(managed);
  });

  it("serializes concurrent leases so only one session is created", async () => {
    const store = new InMemorySessionStore();
    const create = vi.fn(async () => {
      await sleep(30);
      return createManagedSession();
    });
    const [first, second] = await Promise.all([store.lease(ID, create), store.lease(ID, create)]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(first.managed).toBe(second.managed);
    expect(first.resumed).toBe(false);
    expect(second.resumed).toBe(true);
  });

  it("release with retainMs zero evicts immediately even when a retention timer is active", async () => {
    const { store, managed, close } = await leaseSession();
    managed.connectionCount = 0;
    await store.release(ID, 200);
    expect(managed.closeTimer).not.toBeNull();

    await store.release(ID, 0);
    expect(managed.closeTimer).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
    expect(await store.get(ID)).toBeNull();
  });

  it("persists turn metrics state across resumed connections", async () => {
    const { session, turnMetricsTurns } = createManagedSession();
    const track = () => {
      const emitted: BrowserMetricsMessage[] = [];
      const disposers: Array<() => void> = [];
      new TurnMetricsTracker(session, (message) => emitted.push(message), turnMetricsTurns).wire(disposers);
      return { emitted, dispose: () => disposers.forEach((dispose) => dispose()) };
    };
    const first = track();
    void session.start();
    pushPacket(session.bus, "vad.speech_ended", "turn-resume", {}, 100);
    pushPacket(session.bus, "stt.result", "turn-resume", { text: "hello", confidence: 0.99 }, 200);
    pushPacket(session.bus, "llm.delta", "turn-resume", { text: "hi there." }, 300);
    await sleep(10);
    pushPacket(session.bus, "tts.audio", "turn-resume", { audio: new Uint8Array(640), sampleRateHz: 16000 }, 500);
    await waitForCondition(() => turnMetricsTurns.get("turn-resume")?.turnLatency !== undefined);
    first.dispose();

    const resumed = track();
    pushPacket(session.bus, "tts.playout_progress", "turn-resume", { playedOutMs: 20, complete: true }, 700);
    await waitForCondition(() => resumed.emitted.length === 1);
    expect(resumed.emitted[0]).toMatchObject({
      type: "metrics",
      turnId: "turn-resume",
      speechEndMs: 100,
      llmTtftMs: 200,
      ttsTtfbMs: 200,
    });
    resumed.dispose();
    await session.close();
  });

  it("update applies mutations through the store seam", async () => {
    const { store } = await leaseSession();
    store.update(ID, (session) => {
      session.currentContextId = "turn-updated";
      session.inputSequence.lastSequence = 7;
    });
    const loaded = await store.get(ID);
    expect(loaded?.currentContextId).toBe("turn-updated");
    expect(loaded?.inputSequence.lastSequence).toBe(7);
  });

  it("lists and clears all sessions", async () => {
    const { store } = await leaseSession();
    await store.lease("session-b", async () => createManagedSession("session-b"));
    expect((await store.listAll()).map((session) => session.id).sort()).toEqual([ID, "session-b"]);
    await store.clear();
    expect(await store.listAll()).toEqual([]);
  });
});

describe("createVoiceWebSocketServer sessionStore seam", () => {
  it("routes resume through an injected SessionStore", async () => {
    const sessionStore = new InMemorySessionStore();
    const lease = vi.spyOn(sessionStore, "lease");
    const release = vi.spyOn(sessionStore, "release");
    const session = new VoiceAgentSession({ plugins: {} });
    const createSession = vi.fn(() => session);
    const { port } = await startLoopbackTransportServer(createVoiceWebSocketServer, {
      resumeWindowMs: 200,
      sessionStore,
      createSession,
      contextId: () => "turn-test",
    });

    const sessionId = "fake-store-test";
    const url = `ws://127.0.0.1:${String(port)}/ws?sessionId=${sessionId}`;
    const [first, firstReady] = await openBrowserClientAndReadReady(url);
    expect(firstReady).toMatchObject({ sessionId, resumed: false });
    first.close();
    await sleep(20);

    const [, secondReady] = await openBrowserClientAndReadReady(url);
    expect(secondReady).toMatchObject({ sessionId, resumed: true });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(lease.mock.calls.map(([id]) => id)).toEqual([sessionId, sessionId]);
    expect(release).toHaveBeenCalledWith(sessionId, 200);
  });
});
