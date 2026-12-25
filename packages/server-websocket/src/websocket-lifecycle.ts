import { WebSocket } from "ws";

export function startWebSocketHeartbeat(
  socket: WebSocket,
  heartbeatIntervalMs: number,
  disposers: Array<() => void>,
): void {
  if (heartbeatIntervalMs <= 0) return;
  let alive = true;
  const onPong = () => {
    alive = true;
  };
  socket.on("pong", onPong);
  const interval = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (!alive) {
      socket.terminate();
      return;
    }
    alive = false;
    socket.ping();
  }, heartbeatIntervalMs);
  disposers.push(() => {
    clearInterval(interval);
    socket.off("pong", onPong);
  });
}

export interface GracefulClosable {
  close(opts?: { graceful?: boolean; drainDeadlineMs?: number }): Promise<void>;
}

export function installGracefulShutdown(
  server: GracefulClosable,
  opts?: {
    readonly drainDeadlineMs?: number;
    readonly signals?: readonly NodeJS.Signals[];
    readonly onClosed?: () => void;
    readonly onError?: (err: unknown) => void;
  },
): () => void {
  const drainDeadlineMs = opts?.drainDeadlineMs ?? 10_000;
  const signals = opts?.signals ?? (["SIGTERM", "SIGINT"] as const);
  let shuttingDown = false;
  const handler = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    server
      .close({ graceful: true, drainDeadlineMs })
      .then(() => opts?.onClosed?.())
      .catch((err: unknown) => (opts?.onError ? opts.onError(err) : opts?.onClosed?.()));
  };
  for (const signal of signals) process.once(signal, handler);
  return () => {
    for (const signal of signals) process.removeListener(signal, handler);
  };
}
