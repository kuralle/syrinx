import WebSocket, { type RawData } from "ws";
import type { ManagedSocket, SocketData, SocketFactory } from "./index.js";

const TERMINATE_AFTER_CLOSE_MS = 250;

export const createNodeWsSocket: SocketFactory = (url, headers): ManagedSocket => {
  const ws = new WebSocket(url, Object.keys(headers).length > 0 ? { headers } : undefined);
  const verifier = createPongVerifier(ws);
  return {
    ...nodeSocketEvents(ws),
    supportsFramePing: true,
    get isOpen(): boolean {
      return ws.readyState === ws.OPEN;
    },
    verify: verifier.verify,
    dispose: () => {
      verifier.cancel();
      ws.removeAllListeners();
      ws.on("error", () => {});
      try {
        if (ws.readyState === ws.CONNECTING) ws.terminate();
        else ws.close();
      } catch {
      }
    },
  };
};

export type NodeInboundSocket = ManagedSocket & Required<Pick<ManagedSocket, "bufferedAmount" | "close" | "terminate">>;

export function createNodeInboundSocket(ws: WebSocket): NodeInboundSocket {
  const close = (code: number, reason: string): void => {
    if (ws.readyState === ws.CLOSED || ws.readyState === ws.CLOSING) return;
    ws.close(code, reason);
    const timer = setTimeout(() => ws.terminate(), TERMINATE_AFTER_CLOSE_MS);
    timer.unref?.();
    ws.once("close", () => clearTimeout(timer));
  };
  return {
    ...nodeSocketEvents(ws),
    supportsFramePing: true,
    get isOpen(): boolean {
      return ws.readyState === ws.OPEN;
    },
    get bufferedAmount(): number {
      return ws.bufferedAmount;
    },
    verify: createPongVerifier(ws).verify,
    close,
    terminate: () => ws.terminate(),
    dispose: () => close(1000, ""),
  };
}

function nodeSocketEvents(
  ws: WebSocket,
): Pick<ManagedSocket, "send" | "keepAlivePing" | "onOpen" | "onMessage" | "onClose" | "onError"> {
  return {
    send: (data: SocketData) => ws.send(data),
    keepAlivePing: () => {
      try {
        ws.ping();
      } catch {
      }
    },
    onOpen: (handler) => ws.on("open", handler),
    onMessage: (handler) =>
      ws.on("message", (data: RawData, isBinary: boolean) =>
        handler(isBinary ? toUint8(data) : data.toString(), isBinary),
      ),
    onClose: (handler) => ws.on("close", (code: number, reason: Buffer) => handler(code, reason.toString("utf8"))),
    onError: (handler) => ws.on("error", handler),
  };
}

function createPongVerifier(ws: WebSocket): { verify(timeoutMs: number): Promise<boolean>; cancel(): void } {
  let settle: ((alive: boolean) => void) | null = null;
  return {
    cancel: () => settle?.(false),
    verify: (timeoutMs) => {
      settle?.(false);
      if (ws.readyState !== ws.OPEN) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const onPong = (): void => finish(true);
        const finish = (alive: boolean): void => {
          clearTimeout(timer);
          ws.off("pong", onPong);
          settle = null;
          resolve(alive);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        settle = finish;
        ws.once("pong", onPong);
        try {
          ws.ping();
        } catch {
          finish(false);
        }
      });
    },
  };
}

function toUint8(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}
