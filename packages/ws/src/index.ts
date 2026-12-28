import { TimerScheduler, type RetryConfig, type Scheduler, waitForRetryDelay } from "@kuralle-syrinx/core";

export type SocketData = string | Uint8Array;

export interface ManagedSocket {
  readonly isOpen: boolean;
  readonly bufferedAmount?: number;
  send(data: SocketData): void;
  keepAlivePing(): void;
  readonly supportsFramePing?: boolean;
  verify(timeoutMs: number): Promise<boolean>;
  dispose(): void;
  close?(code: number, reason: string): void;
  terminate?(): void;
  onOpen(handler: () => void): void;
  onMessage(handler: (data: SocketData, isBinary: boolean) => void): void;
  onClose(handler: (code: number, reason: string) => void): void;
  onError(handler: (err: Error) => void): void;
}

export type SocketFactory = (url: string, headers: Record<string, string>) => ManagedSocket | Promise<ManagedSocket>;

export interface WebSocketConnectionOptions {
  readonly url: () => string;
  readonly headers?: Record<string, string>;
  readonly socketFactory: SocketFactory;
  readonly retry: RetryConfig;
  readonly maxReconnectAttempts?: number;
  readonly keepAliveIntervalMs?: number;
  readonly keepAliveMessage?: () => SocketData;
  readonly minStableMs?: number;
  readonly maxQuickFailures?: number;
  readonly connectTimeoutMs?: number;
  readonly livenessProbe?: (socket: ManagedSocket) => Promise<boolean>;
  readonly maxReconnectDurationMs?: number;
  readonly scheduler?: Scheduler;
  readonly onMessage: (data: SocketData, isBinary: boolean) => void;
  readonly onConnectionLost?: (err: Error) => void;
  readonly onReconnecting?: () => void;
  readonly onReadyBeforeReplay?: () => void;
  readonly onReconnected?: () => void;
  readonly onUnrecoverable?: (err: Error) => void;
  readonly replayBufferSize?: number;
  readonly onReplay?: (event: "deferred" | "replayed" | "overflow", count: number) => void;
}

const DEFAULT_MIN_STABLE_MS = 5000;
const DEFAULT_MAX_QUICK_FAILURES = 3;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const VERIFY_TIMEOUT_MS = 2000;
let connectionSequence = 0;

export class WebSocketConnection {
  private socket: ManagedSocket | null = null;
  private ready = false;
  private established = false;
  private closed = false;
  private connecting = false;
  private reconnecting = false;
  private connResolver: (() => void) | null = null;
  private connRejecter: ((err: Error) => void) | null = null;
  private abortOpen: (() => void) | null = null;
  private readonly scheduler: Scheduler;
  private readonly keepAliveKey: string;
  private keepAliveScheduled = false;
  private lastSentAtMs = 0;
  private lastConnectAtMs = 0;
  private quickFailures = 0;
  private reconnectBurstStartedAtMs: number | null = null;
  private reconnectBurstResetKey: string;
  private pendingReplay: SocketData[] = [];

  constructor(private readonly opts: WebSocketConnectionOptions) {
    this.scheduler = opts.scheduler ?? new TimerScheduler();
    connectionSequence += 1;
    this.keepAliveKey = `voice-ws.keepalive:${String(connectionSequence)}`;
    this.reconnectBurstResetKey = `voice-ws.burst-reset:${String(connectionSequence)}`;
  }

  private get replayBufferSize(): number {
    return Math.max(0, Math.floor(this.opts.replayBufferSize ?? 0));
  }

  async connect(): Promise<void> {
    this.closed = false;
    this.connecting = true;
    try {
      await this.openSocket();
      this.markEstablished();
    } catch (err) {
      await this.close();
      throw err;
    } finally {
      this.connecting = false;
    }
  }

  private markEstablished(): void {
    this.established = true;
    this.opts.onReadyBeforeReplay?.();
    this.flushReplay();
    this.ready = true;
    this.connResolver?.();
    this.connResolver = null;
    this.connRejecter = null;
  }

  get isReady(): boolean {
    return this.ready;
  }

  send(payload: SocketData): void {
    if (!this.socket || !this.socket.isOpen || !this.established) {
      if (this.replayBufferSize > 0 && !this.closed) {
        this.bufferForReplay(payload);
        return;
      }
      throw new Error("WebSocket is not open");
    }
    this.lastSentAtMs = Date.now();
    this.socket.send(payload);
  }

  private bufferForReplay(payload: SocketData): void {
    this.pendingReplay.push(payload);
    this.opts.onReplay?.("deferred", 1);
    while (this.pendingReplay.length > this.replayBufferSize) {
      this.pendingReplay.shift();
      this.opts.onReplay?.("overflow", 1);
    }
  }

  private flushReplay(): void {
    if (this.pendingReplay.length === 0) return;
    const frames = this.pendingReplay;
    this.pendingReplay = [];
    let replayed = 0;
    for (const frame of frames) {
      if (this.socket?.isOpen) {
        this.socket.send(frame);
        replayed += 1;
      }
    }
    if (replayed > 0) this.opts.onReplay?.("replayed", replayed);
  }

  async ensureReady(): Promise<void> {
    if (this.ready) return;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WebSocket connect timeout")), this.connectTimeoutMs);
      this.connResolver = () => {
        clearTimeout(timeout);
        resolve();
      };
      this.connRejecter = (err) => {
        clearTimeout(timeout);
        reject(err);
      };
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pendingReplay = [];
    this.cancelReconnectBurstReset();
    this.reconnectBurstStartedAtMs = null;
    this.stopKeepAlive();
    this.abortPendingOpen(new Error("WebSocket connection closed"));
    this.connResolver = null;
    this.connRejecter = null;
    this.ready = false;
    this.established = false;
    this.socket?.dispose();
    this.socket = null;
  }

  reset(): void {
    if (this.closed || this.reconnecting) return;
    this.abortPendingOpen(new Error("WebSocket connection reset"));
    this.socket?.dispose();
    this.socket = null;
    this.ready = false;
    this.established = false;
    this.stopKeepAlive();
    void this.tryReconnect();
  }

  private get connectTimeoutMs(): number {
    return this.opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  private async openSocket(): Promise<void> {
    this.abortPendingOpen(new Error("WebSocket connection replaced"));
    this.socket?.dispose();
    this.ready = false;
    this.established = false;

    let socket: ManagedSocket | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const clearDeadline = (): void => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
    };

    const disposeAttempt = (): void => {
      socket?.dispose();
      if (socket === this.socket) this.socket = null;
    };

    try {
      await new Promise<void>((resolve, reject) => {
        deadlineTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          clearDeadline();
          this.abortOpen = null;
          disposeAttempt();
          reject(new Error("WebSocket connect timeout"));
        }, this.connectTimeoutMs);

        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearDeadline();
          this.abortOpen = null;
          fn();
        };

        const bindSocket = (active: ManagedSocket): boolean => active === this.socket;

        this.abortOpen = () => {
          settle(() => reject(new Error("WebSocket connection disposed")));
        };

        void (async () => {
          try {
            const created = await this.opts.socketFactory(this.opts.url(), this.opts.headers ?? {});
            if (settled) {
              created.dispose();
              return;
            }
            socket = created;
            this.socket = created;

            created.onOpen(() => {
              settle(resolve);
              if (!bindSocket(created)) return;
              this.lastConnectAtMs = Date.now();
              this.startKeepAlive();
            });

            created.onMessage((data, isBinary) => {
              if (!bindSocket(created)) return;
              this.opts.onMessage(data, isBinary);
            });

            created.onError((err) => {
              settle(() => reject(err));
              if (!bindSocket(created)) return;
              this.ready = false;
              this.established = false;
              this.connRejecter?.(err);
              this.connResolver = null;
              this.connRejecter = null;
            });

            created.onClose((code, reason) => {
              const closeErr = closeError(code, reason);
              settle(() => reject(closeErr));
              if (!bindSocket(created)) return;
              this.ready = false;
              this.established = false;
              this.stopKeepAlive();
              this.connRejecter?.(closeErr);
              this.connResolver = null;
              this.connRejecter = null;
              if (!this.closed && !this.connecting && !this.reconnecting) {
                this.opts.onConnectionLost?.(closeErr);
                void this.tryReconnect();
              }
            });
          } catch (err) {
            settle(() => reject(err instanceof Error ? err : new Error(String(err))));
          }
        })();
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        clearDeadline();
        this.abortOpen = null;
        disposeAttempt();
      }
      throw err;
    }
  }

  private async verifyConnection(timeoutMs: number): Promise<boolean> {
    const socket = this.socket;
    if (!socket) return false;
    if (socket.supportsFramePing) return socket.verify(timeoutMs);
    if (this.opts.livenessProbe) {
      return await Promise.race([
        this.opts.livenessProbe(socket),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
      ]);
    }
    return socket.verify(timeoutMs);
  }

  private abortPendingOpen(err: Error): void {
    if (!this.abortOpen) return;
    const abort = this.abortOpen;
    this.abortOpen = null;
    abort();
    this.connRejecter?.(err);
    this.connResolver = null;
    this.connRejecter = null;
  }

  private async tryReconnect(): Promise<void> {
    if (this.reconnecting || this.closed) return;
    this.reconnecting = true;
    try {
      const maxDurationMs = this.opts.maxReconnectDurationMs;
      if (maxDurationMs !== undefined) {
        if (this.reconnectBurstStartedAtMs === null) {
          this.reconnectBurstStartedAtMs = Date.now();
        } else if (Date.now() - this.reconnectBurstStartedAtMs > maxDurationMs) {
          this.giveUp(new Error(`WebSocket reconnect exceeded ${String(maxDurationMs)}ms`));
          return;
        }
      }

      if (this.lastConnectAtMs > 0 && Date.now() - this.lastConnectAtMs < this.minStableMs) {
        this.quickFailures += 1;
        if (this.quickFailures >= this.maxQuickFailures) {
          this.giveUp(
            new Error(
              `WebSocket closed within ${String(this.minStableMs)}ms of connecting ` +
                `${String(this.quickFailures)} times — check credentials or provider policy`,
            ),
          );
          return;
        }
      } else {
        this.quickFailures = 0;
      }

      const maxAttempts = this.opts.maxReconnectAttempts ?? this.opts.retry.maxAttempts;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (this.closed) return;
        if (maxDurationMs !== undefined && this.reconnectBurstStartedAtMs !== null) {
          if (Date.now() - this.reconnectBurstStartedAtMs > maxDurationMs) {
            this.giveUp(new Error(`WebSocket reconnect exceeded ${String(maxDurationMs)}ms`));
            return;
          }
        }
        this.opts.onReconnecting?.();
        try {
          await this.openSocket();
          if (this.socket && (await this.verifyConnection(VERIFY_TIMEOUT_MS))) {
            this.scheduleReconnectBurstReset();
            this.markEstablished();
            this.opts.onReconnected?.();
            return;
          }
        } catch {
        }
        if (this.closed) return;
        await waitForRetryDelay(attempt, this.opts.retry);
      }
      this.giveUp(new Error(`failed to reconnect after ${String(maxAttempts)} attempts`));
    } finally {
      this.reconnecting = false;
    }
  }

  private giveUp(err: Error): void {
    this.closed = true;
    this.cancelReconnectBurstReset();
    this.stopKeepAlive();
    this.socket?.dispose();
    this.socket = null;
    this.opts.onUnrecoverable?.(err);
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    const intervalMs = this.opts.keepAliveIntervalMs ?? 0;
    if (intervalMs <= 0) return;
    const wakeIn = (delayMs: number): void => {
      this.keepAliveScheduled = true;
      this.scheduler.schedule(this.keepAliveKey, delayMs, tick);
    };
    const tick = (): void => {
      this.keepAliveScheduled = false;
      const socket = this.socket;
      if (this.closed || !socket || !socket.isOpen) return;
      const busyForMs = this.lastSentAtMs + intervalMs - Date.now();
      if (busyForMs > 0) return wakeIn(busyForMs);
      if (this.opts.keepAliveMessage) {
        socket.send(this.opts.keepAliveMessage());
      } else {
        socket.keepAlivePing();
      }
      if (!this.closed && socket.isOpen) wakeIn(intervalMs);
    };
    wakeIn(intervalMs);
  }

  private stopKeepAlive(): void {
    if (!this.keepAliveScheduled) return;
    this.scheduler.cancel(this.keepAliveKey);
    this.keepAliveScheduled = false;
  }

  private get minStableMs(): number {
    return this.opts.minStableMs ?? DEFAULT_MIN_STABLE_MS;
  }

  private get maxQuickFailures(): number {
    return this.opts.maxQuickFailures ?? DEFAULT_MAX_QUICK_FAILURES;
  }

  private cancelReconnectBurstReset(): void {
    this.scheduler.cancel(this.reconnectBurstResetKey);
  }

  private scheduleReconnectBurstReset(): void {
    if (this.reconnectBurstStartedAtMs === null) return;
    const burstStarted = this.reconnectBurstStartedAtMs;
    const stableMs = this.minStableMs * 2;
    this.cancelReconnectBurstReset();
    this.scheduler.schedule(this.reconnectBurstResetKey, stableMs, () => {
      if (this.reconnectBurstStartedAtMs === burstStarted && this.ready && this.socket?.isOpen) {
        this.reconnectBurstStartedAtMs = null;
      }
    });
  }
}

function closeError(code: number, reason: string): Error {
  const reasonText = reason.trim();
  return new Error(
    reasonText
      ? `WebSocket closed unexpectedly: code=${code} reason=${reasonText}`
      : `WebSocket closed unexpectedly: code=${code}`,
  );
}
