import { CallRefusedError } from "./call-refused.js";
import { SessionState, TimerScheduler, type Scheduler, type VoiceAgentSession } from "@kuralle-syrinx/core";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";
import type { ManagedSession, SessionStore } from "./session-store.js";
import { closeSocket, sendJsonCapped, socketDataByteLength } from "./socket-io.js";
import { nonNegativeInteger, positiveInteger } from "./transport-helpers.js";

export interface ConnectionLimits {
  readonly startupTimeoutMs: number;
  readonly maxSessionDurationMs: number;
  readonly maxInboundMessageBytes: number;
  readonly maxBufferedAmountBytes: number;
  readonly resumeWindowMs: number;
  readonly keepAliveIntervalMs: number;
  readonly idleTimeoutMs: number;
}

export const DEFAULT_LIMITS: ConnectionLimits = {
  startupTimeoutMs: 15_000,
  maxSessionDurationMs: 30 * 60_000,
  maxInboundMessageBytes: 2 * 1024 * 1024,
  maxBufferedAmountBytes: 8 * 1024 * 1024,
  resumeWindowMs: 15_000,
  keepAliveIntervalMs: 15_000,
  idleTimeoutMs: 60_000,
};

export function resolveLimits(
  options: Partial<ConnectionLimits>,
  defaults: Partial<ConnectionLimits> = {},
): ConnectionLimits {
  const base = { ...DEFAULT_LIMITS, ...defaults };
  return {
    startupTimeoutMs: nonNegativeInteger(options.startupTimeoutMs) ?? base.startupTimeoutMs,
    maxSessionDurationMs: nonNegativeInteger(options.maxSessionDurationMs) ?? base.maxSessionDurationMs,
    maxInboundMessageBytes: positiveInteger(options.maxInboundMessageBytes) ?? base.maxInboundMessageBytes,
    maxBufferedAmountBytes: positiveInteger(options.maxBufferedAmountBytes) ?? base.maxBufferedAmountBytes,
    resumeWindowMs: nonNegativeInteger(options.resumeWindowMs) ?? base.resumeWindowMs,
    keepAliveIntervalMs: nonNegativeInteger(options.keepAliveIntervalMs) ?? base.keepAliveIntervalMs,
    idleTimeoutMs: nonNegativeInteger(options.idleTimeoutMs) ?? base.idleTimeoutMs,
  };
}

export interface ConnectionHost {
  readonly socket: ManagedSocket;
  readonly limits: ConnectionLimits;
  readonly sessionStore: SessionStore;
  readonly timerPrefix: string;
  readonly scheduler?: Scheduler;
  readonly connectedAtMs?: number;
  readonly onSession?: (session: VoiceAgentSession, disposers: Array<() => void>) => void;
  readonly onTeardown?: () => void;
}

export type ConnectionErrorCategory =
  | "invalid_input"
  | "session_timeout"
  | "idle_timeout"
  | "startup_timeout"
  | "call_refused"
  | "initialization";

export interface SessionLink {
  readonly session: VoiceAgentSession;
  readonly managed: ManagedSession;
  readonly resumed: boolean;
  readonly disposers: Array<() => void>;
}

export interface ConnectionProtocol {
  readonly sessionId: string;
  readonly initialContextId: string;
  readonly ended: boolean;
  wire(link: SessionLink): void;
  receive(data: SocketData, isBinary: boolean): void;
  onDisconnect(): void;
  errorMessage(category: ConnectionErrorCategory, message: string): unknown;
  drainAndClose(deadlineMs: number): Promise<void>;
}

class StartupTimeoutError extends Error {}

export async function runConnection(
  host: ConnectionHost,
  protocol: ConnectionProtocol,
  createSession: () => VoiceAgentSession | Promise<VoiceAgentSession>,
): Promise<void> {
  const { socket, limits, sessionStore, timerPrefix } = host;
  if (!socket.isOpen) return;
  const scheduler = host.scheduler ?? new TimerScheduler();
  const disposers: Array<() => void> = [];
  const pending: Array<{ data: SocketData; isBinary: boolean }> = [];
  let pendingBytes = 0;
  let lastMessageMs = Date.now();
  let ready = false;
  let closed = false;
  let wired = false;
  let expired = false;
  let managed: ManagedSession | null = null;

  const sendError = (category: ConnectionErrorCategory, message: string): void => {
    const payload = protocol.errorMessage(category, message);
    if (payload !== undefined) sendJsonCapped(socket, payload, limits.maxBufferedAmountBytes);
  };
  const releaseLease = (lease: ManagedSession, retainMs: number): void => {
    lease.connectionCount = Math.max(0, lease.connectionCount - 1);
    void sessionStore.release(lease.id, retainMs);
  };
  const teardown = (): void => {
    if (closed) return;
    closed = true;
    if (wired) protocol.onDisconnect();
    for (const dispose of disposers.splice(0)) dispose();
    if (managed) releaseLease(managed, expired || protocol.ended ? 0 : limits.resumeWindowMs);
    host.onTeardown?.();
  };
  const shutdown = (code: number, reason: string): void => {
    closeSocket(socket, code, reason);
    if (!socket.close) teardown();
  };
  const schedule = (name: string, delayMs: number, run: () => void): void => {
    scheduler.schedule(`${timerPrefix}.${name}`, delayMs, run);
  };
  const reportFailure = (err: unknown): void => sendError("invalid_input", errorText(err));

  socket.onMessage((data, isBinary) => {
    if (closed) return;
    lastMessageMs = Date.now();
    const byteLength = socketDataByteLength(data);
    if (byteLength > limits.maxInboundMessageBytes) {
      sendError("invalid_input", `Websocket message exceeds maxInboundMessageBytes (${String(limits.maxInboundMessageBytes)})`);
      shutdown(1009, "websocket message too large");
      return;
    }
    if (ready) {
      try {
        protocol.receive(data, isBinary);
      } catch (err) {
        reportFailure(err);
      }
      return;
    }
    pendingBytes += byteLength;
    if (pendingBytes > limits.maxInboundMessageBytes) {
      sendError(
        "invalid_input",
        `Pending websocket input exceeds maxInboundMessageBytes (${String(limits.maxInboundMessageBytes)}) before session ready`,
      );
      shutdown(1009, "websocket pending input too large");
      return;
    }
    pending.push({ data: typeof data === "string" ? data : data.slice(), isBinary });
  });
  socket.onClose(teardown);
  socket.onError(teardown);

  let admissionStartedAtMs: number | undefined;
  let admissionEndedAtMs: number | undefined;
  let created: VoiceAgentSession | undefined;
  let startupTimedOut = false;
  const abortIfAbandoned = async (session: VoiceAgentSession): Promise<void> => {
    if (!closed && !startupTimedOut) return;
    await session.close().catch(() => undefined);
    throw new Error("websocket session startup aborted");
  };
  const lease = sessionStore.lease(protocol.sessionId, async () => {
    admissionStartedAtMs = Date.now();
    const session = await createSession();
    created = session;
    await abortIfAbandoned(session);
    await session.start();
    admissionEndedAtMs = Date.now();
    await abortIfAbandoned(session);
    return {
      id: protocol.sessionId,
      session,
      currentContextId: protocol.initialContextId,
      contextSampleRates: new Map(),
      inputSequence: { lastSequence: null },
      turnMetricsTurns: new Map(),
      closeTimer: null,
      connectionCount: 1,
    };
  });

  try {
    const leased = await withDeadline(lease, limits.startupTimeoutMs, scheduler, `${timerPrefix}.startup_timeout`);
    if (closed) {
      releaseLease(leased.managed, limits.resumeWindowMs);
      return;
    }
    managed = leased.managed;
    const { session } = managed;
    const hangUp = (): void => {
      expired = true;
      shutdown(1000, "voice session ended");
    };
    if (session.state === SessionState.Closed) {
      hangUp();
      return;
    }
    session.on("closed", hangUp);
    disposers.push(() => session.off("closed", hangUp));

    if (limits.maxSessionDurationMs > 0) {
      schedule("max_session_duration", limits.maxSessionDurationMs, () => {
        expired = true;
        sendError("session_timeout", "Websocket max session duration exceeded");
        shutdown(1000, "websocket max session duration exceeded");
      });
      disposers.push(() => scheduler.cancel(`${timerPrefix}.max_session_duration`));
    }
    if (limits.keepAliveIntervalMs > 0) {
      const heartbeat = (): void => {
        if (closed) return;
        if (limits.idleTimeoutMs > 0 && Date.now() - lastMessageMs > limits.idleTimeoutMs) {
          sendError("idle_timeout", `Websocket idle for more than idleTimeoutMs (${String(limits.idleTimeoutMs)})`);
          shutdown(1000, "websocket idle");
          return;
        }
        schedule("keep_alive", limits.keepAliveIntervalMs, heartbeat);
      };
      schedule("keep_alive", limits.keepAliveIntervalMs, heartbeat);
      disposers.push(() => scheduler.cancel(`${timerPrefix}.keep_alive`));
    }

    const wiringStartedAtMs = Date.now();
    host.onSession?.(session, disposers);
    protocol.wire({ session, managed, resumed: leased.resumed, disposers });
    wired = true;
    ready = true;
    session.noteSessionStart({
      ...(host.connectedAtMs !== undefined
        ? { connectedAtMs: host.connectedAtMs, pluginInitStartedAtMs: wiringStartedAtMs }
        : {}),
      ...(admissionStartedAtMs !== undefined ? { admissionStartedAtMs } : {}),
      ...(admissionEndedAtMs !== undefined ? { admissionEndedAtMs } : {}),
      readyAtMs: Date.now(),
    });
    for (const message of pending.splice(0)) {
      try {
        protocol.receive(message.data, message.isBinary);
      } catch (err) {
        reportFailure(err);
      }
    }
  } catch (err) {
    startupTimedOut = err instanceof StartupTimeoutError;
    if (startupTimedOut) {
      void created?.close().catch(() => undefined);
      void lease.then((late) => releaseLease(late.managed, 0)).catch(() => undefined);
    }
    if (err instanceof CallRefusedError) {
      sendError("call_refused", err.message);
      shutdown(1013, "try again later");
      return;
    }
    sendError(startupTimedOut ? "startup_timeout" : "initialization", errorText(err));
    shutdown(1011, "session initialization failed");
  }
}

export function sanitizeSessionId(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(trimmed) ? trimmed : `session-${crypto.randomUUID()}`;
}

export function sessionIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const { searchParams } = new URL(url, "http://localhost");
    return searchParams.get("sessionId") ?? searchParams.get("session_id");
  } catch {
    return null;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, scheduler: Scheduler, key: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  const timeout = new Promise<never>((_resolve, reject) => {
    scheduler.schedule(key, timeoutMs, () => {
      reject(new StartupTimeoutError(`websocket session startup exceeded ${String(timeoutMs)}ms`));
    });
  });
  return Promise.race([promise, timeout]).finally(() => scheduler.cancel(key));
}
