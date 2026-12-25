import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PipelineBusImpl, Route, type SttReconfigurePartial } from "@kuralle-syrinx/core";
import type { ManagedSocket, SocketData, SocketFactory } from "@kuralle-syrinx/ws";
import { startStreamingSttSession } from "./session.js";
import type { SttEvent, SttWireProtocol } from "./types.js";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

const CONFIG = JSON.stringify({ op: "config" });
const FINALIZE = JSON.stringify({ op: "finalize" });

class FakeSocket implements ManagedSocket {
  isOpen = false;
  sent: SocketData[] = [];
  private openHandler: (() => void) | null = null;
  private messageHandler: ((data: SocketData, isBinary: boolean) => void) | null = null;

  send(data: SocketData): void {
    if (!this.isOpen) throw new Error("WebSocket is not open");
    this.sent.push(data);
  }
  keepAlivePing(): void {}
  async verify(): Promise<boolean> {
    return this.isOpen;
  }
  dispose(): void {
    this.isOpen = false;
  }
  onOpen(handler: () => void): void {
    this.openHandler = handler;
  }
  onMessage(handler: (data: SocketData, isBinary: boolean) => void): void {
    this.messageHandler = handler;
  }
  onClose(): void {}
  onError(): void {}
  openNow(): void {
    this.isOpen = true;
    this.openHandler?.();
  }
  receive(data: SocketData, isBinary = false): void {
    this.messageHandler?.(data, isBinary);
  }
}

class SessionProtocol implements SttWireProtocol {
  encodeFinalize(): readonly SocketData[] {
    return [FINALIZE];
  }

  onOpen(): readonly SocketData[] {
    return [CONFIG];
  }

  encodeReconfigure(partial: SttReconfigurePartial): readonly SocketData[] {
    return [JSON.stringify({ type: "Configure", ...partial })];
  }

  decode(data: SocketData): readonly SttEvent[] {
    if (typeof data !== "string") return [];
    const m = JSON.parse(data) as { t?: string; text?: string };
    if (m.t === "final") {
      return [{ type: "final", contextId: "", text: m.text ?? "x", speechFinal: true }];
    }
    return [];
  }
}

async function startSession() {
  const sockets: FakeSocket[] = [];
  const socketFactory: SocketFactory = () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    setTimeout(() => socket.openNow(), 0);
    return socket;
  };
  const bus = new PipelineBusImpl();
  const started = bus.start();
  const session = await startStreamingSttSession(bus, {
    protocol: new SessionProtocol(),
    provider: { name: "fake", model: "stt" },
    url: () => "ws://example.test/stt",
    socketFactory,
    retry: { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 5 },
    format: { encoding: "pcm_s16le", sampleRateHz: 16000, channels: 1 },
  });
  onTestFinished(async () => {
    await session.dispose();
    bus.stop();
    await started;
  });
  return { bus, session, sockets };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("startStreamingSttSession", () => {
  it("sends onOpen frames on connect before audio replay", async () => {
    const { sockets } = await startSession();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.sent).toEqual([CONFIG]);
  });

  it("reconfigure sends encodeReconfigure frames; reset forces a reconnect", async () => {
    const { session, sockets } = await startSession();
    sockets[0]!.sent = [];
    session.reconfigure({ keyterms: ["Syrinx"], eotThreshold: 0.9 });
    expect(sockets[0]!.sent).toEqual([
      JSON.stringify({ type: "Configure", keyterms: ["Syrinx"], eotThreshold: 0.9 }),
    ]);

    session.reset();
    await delay(30);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets.at(-1)!.sent).toContainEqual(CONFIG);
  });

  it("sends media-lane audio before a critical-lane finalize, including while reconnecting", async () => {
    const { bus, session, sockets } = await startSession();
    const audio = [1, 2, 3].map((n) => new Uint8Array([n, 0]));

    session.reset();
    for (const chunk of audio) {
      pushPacket(bus, "stt.audio", "t1", { audio: chunk });
    }
    bus.push(Route.Critical, { kind: "stt.finalize", contextId: "t1", timestampMs: Date.now() });

    await vi.waitFor(() => {
      expect(sockets.at(-1)!.sent).toContainEqual(FINALIZE);
    });
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets.at(-1)!.sent).toEqual([CONFIG, ...audio, FINALIZE]);
  });

  it("wires stt.audio through the engine and decodes finals onto the bus", async () => {
    const { bus, sockets } = await startSession();
    const results = collectPackets(bus, "stt.result");
    pushPacket(bus, "stt.audio", "t1", { audio: new Uint8Array(4) });
    await delay(10);
    expect(sockets[0]!.sent.some((f) => f instanceof Uint8Array)).toBe(true);

    sockets[0]!.receive(JSON.stringify({ t: "final", text: "hello" }));
    await delay(10);
    expect(results).toEqual([
      expect.objectContaining({ kind: "stt.result", contextId: "t1", text: "hello" }),
    ]);
  });
});
