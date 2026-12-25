import { describe, expect, it } from "vitest";
import { WebSocketConnection, type ManagedSocket, type SocketData } from "./index.js";

class VerifiedLaterSocket implements ManagedSocket {
  isOpen = false;
  readonly sent: SocketData[] = [];
  private opened: () => void = () => {};
  constructor() {
    setTimeout(() => {
      this.isOpen = true;
      this.opened();
    }, 0);
  }
  send(data: SocketData): void {
    this.sent.push(data);
  }
  keepAlivePing(): void {}
  async verify(): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return this.isOpen;
  }
  dispose(): void {
    this.isOpen = false;
  }
  onOpen(handler: () => void): void {
    this.opened = handler;
  }
  onMessage(): void {}
  onClose(): void {}
  onError(): void {}
}

describe("ensureReady during a reconnect", () => {
  it("resolves only once send() is accepted, after the provider config frame", async () => {
    const sockets: VerifiedLaterSocket[] = [];
    const conn = new WebSocketConnection({
      url: () => "ws://example.test",
      socketFactory: () => {
        const socket = new VerifiedLaterSocket();
        sockets.push(socket);
        return socket;
      },
      retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
      onMessage: () => {},
      onReadyBeforeReplay: () => conn.send("config"),
    });
    await conn.connect();

    conn.reset();
    await conn.ensureReady();
    conn.send("audio");

    expect(sockets.at(-1)?.sent).toEqual(["config", "audio"]);
    await conn.close();
  });
});
