import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";

export interface VoiceConnection {
  readonly id: string;
  readonly readyState: number;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export interface ConnectionSocketController {
  message(data: string | ArrayBuffer): void;
  close(code: number, reason: string): void;
  error(err?: Error): void;
}

const WEBSOCKET_OPEN = 1;

export function connectionManagedSocket(connection: VoiceConnection): {
  readonly socket: ManagedSocket;
  readonly controller: ConnectionSocketController;
} {
  const messageHandlers = new Set<(data: SocketData, isBinary: boolean) => void>();
  const closeHandlers = new Set<(code: number, reason: string) => void>();
  const errorHandlers = new Set<(err: Error) => void>();
  let closed = false;

  const fireClose = (code: number, reason: string): void => {
    if (closed) return;
    closed = true;
    for (const handler of [...closeHandlers]) handler(code, reason);
  };

  const hangUp = (code: number, reason: string): void => {
    fireClose(code, reason);
    try {
      connection.close(code, reason);
    } catch {
    }
  };

  return {
    socket: {
      get isOpen(): boolean {
        return !closed && connection.readyState === WEBSOCKET_OPEN;
      },
      send: (data) => connection.send(data),
      keepAlivePing: () => undefined,
      verify: async () => !closed && connection.readyState === WEBSOCKET_OPEN,
      close: hangUp,
      dispose: () => hangUp(1001, "server going away"),
      onOpen: (handler) => {
        if (connection.readyState === WEBSOCKET_OPEN) queueMicrotask(handler);
      },
      onMessage: (handler) => {
        messageHandlers.add(handler);
      },
      onClose: (handler) => {
        closeHandlers.add(handler);
      },
      onError: (handler) => {
        errorHandlers.add(handler);
      },
    },
    controller: {
      message(data) {
        if (typeof data === "string") {
          for (const handler of [...messageHandlers]) handler(data, false);
          return;
        }
        const bytes = new Uint8Array(data);
        for (const handler of [...messageHandlers]) handler(bytes, true);
      },
      close(code, reason) {
        fireClose(code, reason);
      },
      error(err) {
        const error = err ?? new Error("WebSocket error");
        for (const handler of [...errorHandlers]) handler(error);
      },
    },
  };
}
