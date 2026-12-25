import type { ManagedSocket, SocketData, SocketFactory } from "./index.js";

export interface WebSocketLike {
  readyState: number;
  binaryType: string;
  send(data: string | ArrayBufferView | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: WebSocketEventLike) => void): void;
}

export interface WebSocketEventLike {
  readonly data?: string | ArrayBuffer;
  readonly code?: number;
  readonly reason?: string;
}

const WEBSOCKET_OPEN = 1;

export const createWebSocketAdapter: SocketFactory = (url): ManagedSocket => {
  const ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (!ctor) throw new Error("global WebSocket is not available in this runtime");
  return wrapWebSocket(new ctor(url));
};

export function wrapWebSocket(ws: WebSocketLike): ManagedSocket {
  ws.binaryType = "arraybuffer";
  return {
    get isOpen(): boolean {
      return ws.readyState === WEBSOCKET_OPEN;
    },
    send: (data: SocketData) => ws.send(data),
    keepAlivePing: () => {
    },
    verify: async (_timeoutMs: number): Promise<boolean> => ws.readyState === WEBSOCKET_OPEN,
    dispose: () => {
      try {
        ws.close();
      } catch {
      }
    },
    onOpen: (handler) => {
      if (ws.readyState === WEBSOCKET_OPEN) {
        queueMicrotask(handler);
        return;
      }
      ws.addEventListener("open", () => handler());
    },
    onMessage: (handler) =>
      ws.addEventListener("message", (event) => {
        const payload = event.data;
        if (typeof payload === "string") {
          handler(payload, false);
        } else if (payload) {
          handler(new Uint8Array(payload), true);
        }
      }),
    onClose: (handler) => ws.addEventListener("close", (event) => handler(event.code ?? 1006, event.reason ?? "")),
    onError: (handler) => ws.addEventListener("error", () => handler(new Error("WebSocket error"))),
  };
}
