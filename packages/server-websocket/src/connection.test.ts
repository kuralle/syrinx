import { describe, expect, it, vi } from "vitest";
import { ErrorCategory, Route, type VoiceAgentSession, type VoicePacket } from "@kuralle-syrinx/core";
import { runConnection, resolveLimits, type ConnectionHost, type ConnectionProtocol } from "./connection.js";
import { InMemorySessionStore } from "./session-store.js";
import { sendJsonCapped } from "./socket-io.js";
import { FakeSocket, observedSession, sleep } from "./test-helpers.js";

const protocol: ConnectionProtocol = {
  sessionId: "s1",
  initialContextId: "turn-0",
  ended: false,
  wire: () => undefined,
  receive: () => undefined,
  onDisconnect: () => undefined,
  errorMessage: (category, message) => ({ category, message }),
  drainAndClose: async () => undefined,
};

function connect(
  createSession: (session: VoiceAgentSession, socket: FakeSocket) => VoiceAgentSession | Promise<VoiceAgentSession>,
  host: Partial<ConnectionHost> = {},
) {
  const socket = new FakeSocket();
  const { session } = observedSession();
  const starts: Array<Record<string, unknown>> = [];
  session.on("session_start", (event) => void starts.push({ ...event }));
  const running = runConnection(
    {
      socket,
      sessionStore: new InMemorySessionStore(),
      timerPrefix: "test",
      ...host,
      limits: host.limits ?? resolveLimits({ keepAliveIntervalMs: 0, resumeWindowMs: 0 }),
    },
    protocol,
    () => createSession(session, socket),
  );
  return { socket, session, starts, running };
}

describe("session_start", () => {
  it("is emitted once, attributing only the stages the host observed", async () => {
    const { starts, running, socket } = connect((session) => session);
    await running;
    expect(starts).toHaveLength(1);
    expect(starts[0]).toHaveProperty("admissionMs");
    expect(starts[0]).not.toHaveProperty("transportMs");
    expect(starts[0]).not.toHaveProperty("pluginInitMs");
    expect(starts[0]!.unattributedMs).toBe(Number(starts[0]!.totalMs) - Number(starts[0]!.admissionMs));
    socket.dispose();
  });

  it("adds transport and plugin time when the host knows when the socket connected", async () => {
    const { starts, running, socket } = connect((session) => session, { connectedAtMs: Date.now() });
    await running;
    const { totalMs, transportMs, admissionMs, pluginInitMs, unattributedMs } = starts[0]!;
    expect(unattributedMs).toBe(Number(totalMs) - Number(transportMs) - Number(admissionMs) - Number(pluginInitMs));
    socket.dispose();
  });

  it("is not emitted when creating the session fails", async () => {
    const { socket, starts, running } = connect(() => {
      throw new Error("admission failed");
    });
    await running;
    expect(starts).toEqual([]);
    expect(socket.json()).toEqual([{ category: "initialization", message: "admission failed" }]);
    expect(socket.closed?.code).toBe(1011);
  });

  it("is not emitted when the socket closes during startup, and the session is closed", async () => {
    const { session, starts, running } = connect((session, socket) => {
      socket.close(1006, "");
      return session;
    });
    const close = vi.spyOn(session, "close");
    await running;
    expect(starts).toEqual([]);
    expect(close).toHaveBeenCalled();
  });

  it("closes a session that arrives after the startup deadline", async () => {
    const { session, starts, running } = connect(async (session) => {
      await sleep(20);
      return session;
    }, { limits: resolveLimits({ startupTimeoutMs: 5 }) });
    const close = vi.spyOn(session, "close");
    await running;
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(starts).toEqual([]);
  });

  it("never creates a session for a socket that is already closed", async () => {
    const socket = new FakeSocket();
    socket.isOpen = false;
    const createSession = vi.fn();
    await runConnection(
      { socket, limits: resolveLimits({}), sessionStore: new InMemorySessionStore(), timerPrefix: "test" },
      protocol,
      createSession,
    );
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("a session that ends during the call", () => {
  it.each([
    ["a fatal provider error", "tts.error", { component: "tts", category: ErrorCategory.Authentication, cause: new Error("bad key"), isRecoverable: false }],
    ["the idle limit", "session.disconnect", { reason: "idle_timeout: 3 consecutive" }],
  ] as const)("hangs up instead of leaving the caller on a silent line after %s", async (_case, kind, fields) => {
    const sessionStore = new InMemorySessionStore();
    const { socket, session, running } = connect((session) => session, {
      sessionStore,
      limits: resolveLimits({ keepAliveIntervalMs: 0, resumeWindowMs: 60_000 }),
    });
    await running;
    session.bus.push(Route.Critical, { ...fields, kind, contextId: "turn-0", timestampMs: Date.now() } as VoicePacket);
    await vi.waitFor(() => expect(socket.closed).not.toBeNull());

    expect(await sessionStore.get("s1")).toBeNull();
  });

  it("hangs up on a caller who comes back to a session that ended while they were away", async () => {
    const sessionStore = new InMemorySessionStore();
    const host = { sessionStore, limits: resolveLimits({ keepAliveIntervalMs: 0, resumeWindowMs: 60_000 }) };
    const first = connect((session) => session, host);
    await first.running;
    first.socket.close(1006, "");
    await first.session.close();
    const again = connect((session) => session, host);
    await again.running;

    expect(again.socket.closed).not.toBeNull();
    expect(await sessionStore.get("s1")).toBeNull();
  });
});

describe("sendJsonCapped", () => {
  const message = { event: "media" };
  const size = JSON.stringify(message).length;

  it.each([
    ["sends up to the cap", 0, size, true],
    ["refuses one byte over the cap", 0, size - 1, false],
    ["counts bytes already buffered", 1, size, false],
  ])("%s", (_case, bufferedAmount, cap, sent) => {
    const socket = new FakeSocket();
    socket.bufferedAmount = bufferedAmount;
    expect(sendJsonCapped(socket, message, cap)).toBe(sent);
    expect(socket.json()).toEqual(sent ? [message] : []);
    expect(socket.closed?.code).toBe(sent ? undefined : 1013);
  });

  it("sends nothing on a socket that is not open", () => {
    const socket = new FakeSocket();
    socket.isOpen = false;
    expect(sendJsonCapped(socket, message, 1_000)).toBe(false);
    expect(socket.sent).toEqual([]);
  });
});
