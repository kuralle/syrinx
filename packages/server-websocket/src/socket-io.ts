import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function socketDataToText(data: SocketData): string {
  return typeof data === "string" ? data : decoder.decode(data);
}

export function socketDataByteLength(data: SocketData): number {
  return typeof data === "string" ? encoder.encode(data).byteLength : data.byteLength;
}

export function closeSocket(socket: ManagedSocket, code: number, reason: string): void {
  if (socket.close) socket.close(code, reason);
  else socket.dispose();
}

export function sendCapped(socket: ManagedSocket, data: SocketData, maxBufferedAmountBytes: number): boolean {
  if (!socket.isOpen) return false;
  if (
    socket.bufferedAmount !== undefined
    && socket.bufferedAmount + socketDataByteLength(data) > maxBufferedAmountBytes
  ) {
    closeSocket(socket, 1013, "websocket send buffer exceeded");
    return false;
  }
  socket.send(data);
  return true;
}

export function sendJsonCapped(socket: ManagedSocket, value: unknown, maxBufferedAmountBytes: number): boolean {
  return sendCapped(socket, JSON.stringify(value), maxBufferedAmountBytes);
}
