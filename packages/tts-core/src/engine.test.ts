import { describe, expect, it } from "vitest";
import { Route, type AudioFormat } from "@kuralle-syrinx/core";
import type { SocketData } from "@kuralle-syrinx/ws";
import { createTtsEngine } from "./engine.js";
import {
  attributionKey,
  type AttributionKey,
  type TimerHandle,
  type TimerPort,
  type Transport,
  type WireEvent,
  type WireProtocol,
} from "./types.js";

const FORMAT: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 24000, channels: 1 };
const SESSION = attributionKey("session");
const FINISH_MS = 2000;

class FakeTimer implements TimerPort {
  private readonly timers = new Map<number, { due: number; fn: () => void }>();
  private next = 0;
  private time = 0;
  set(ms: number, fn: () => void): TimerHandle {
    const handle = this.next++;
    this.timers.set(handle, { due: this.time + ms, fn });
    return handle;
  }
  clear(handle: TimerHandle): void {
    this.timers.delete(handle as number);
  }
  advance(ms: number): void {
    this.time += ms;
    for (const [handle, entry] of [...this.timers].sort((a, b) => a[1].due - b[1].due)) {
      if (entry.due > this.time || !this.timers.delete(handle)) continue;
      entry.fn();
    }
  }
}

class SingleProtocol implements WireProtocol {
  attributionFor(contextId: string) {
    return { key: SESSION, contextId };
  }
  encodeText(_key: AttributionKey, text: string): SocketData[] {
    return [JSON.stringify({ op: "text", text })];
  }
  encodeFinish(): SocketData[] {
    return [JSON.stringify({ op: "finish" })];
  }
  encodeCancel(): SocketData[] {
    return [JSON.stringify({ op: "clear" })];
  }
  encodeClose(): SocketData[] {
    return [];
  }
  decode(data: SocketData): WireEvent[] {
    return decodeTestFrame(data);
  }
}

class MultiplexProtocol implements WireProtocol {
  private readonly seq = new Map<string, number>();
  attributionFor(contextId: string) {
    const n = this.seq.get(contextId) ?? 0;
    this.seq.set(contextId, n + 1);
    return { key: attributionKey(`${contextId}:${n}`), contextId };
  }
  encodeText(key: AttributionKey, text: string): SocketData[] {
    return [JSON.stringify({ op: "speak", key, text })];
  }
  encodeFinish(): SocketData[] {
    return [];
  }
  encodeCancel(key: AttributionKey): SocketData[] {
    return [JSON.stringify({ op: "cancel", key })];
  }
  encodeClose(): SocketData[] {
    return [JSON.stringify({ op: "eos" })];
  }
  decode(data: SocketData): WireEvent[] {
    return decodeTestFrame(data);
  }
}

function decodeTestFrame(data: SocketData): WireEvent[] {
  const m = JSON.parse(data as string) as { t?: string; key?: string; pcm?: number[]; msg?: string };
  const key = m.key !== undefined ? attributionKey(m.key) : SESSION;
  switch (m.t) {
    case "audio":
      return [{ type: "audio", key, pcm: Uint8Array.from(m.pcm ?? []) }];
    case "done":
      return [{ type: "utterance_end", key }];
    case "end":
      return [{ type: "context_end", key }];
    case "err":
      return [{ type: "error", key: m.key !== undefined ? key : null, error: new Error(m.msg ?? "err") }];
    case "boom":
      throw new Error("decode failure");
    default:
      return [];
  }
}

function harness(protocol: WireProtocol, opts: { sendThrows?: boolean } = {}) {
  const sent: SocketData[] = [];
  const pushed: Array<{ route: Route; packet: Record<string, unknown> }> = [];
  const timer = new FakeTimer();
  let isOpen = !opts.sendThrows;
  const transport: Transport = {
    ensureReady: async () => {},
    send: (frame) => {
      if (!isOpen) throw new Error("WebSocket is not open");
      sent.push(frame);
    },
    close: async () => {
      isOpen = false;
    },
  };
  const engine = createTtsEngine({
    protocol,
    transport,
    sink: { push: (route, packet) => pushed.push({ route, packet: packet as Record<string, unknown> }) },
    format: FORMAT,
    sampleRateHz: 24000,
    provider: { name: "fake", model: "m" },
    finishTimeoutMs: FINISH_MS,
    metricPrefix: "tts.fake",
    timer,
    now: () => 1000,
  });
  const byKind = (kind: string) => pushed.filter((p) => p.packet["kind"] === kind).map((p) => p.packet);
  return {
    engine,
    sent,
    timer,
    receive: (t: string, fields: Record<string, unknown> = {}): void =>
      engine.onMessage(JSON.stringify({ t, ...fields }), false),
    pcm: () => byKind("tts.audio").map((packet) => [...(packet["audio"] as Uint8Array)]),
    audio: () => byKind("tts.audio"),
    ends: () => byKind("tts.end"),
    errors: () => byKind("tts.error"),
    timedOut: () => byKind("metric.conversation").some((m) => m["name"] === "tts.fake.finish_timeout"),
  };
}

describe("TtsEngine — single-context (grok-shape)", () => {
  it("carries an odd trailing byte across frames, then emits aligned PCM and ends on utterance_end", async () => {
    const h = harness(new SingleProtocol());
    await h.engine.onText("hello", "ctx1");
    expect(h.sent).toEqual([JSON.stringify({ op: "text", text: "hello" })]);

    h.receive("audio", { pcm: [1] });
    expect(h.pcm()).toEqual([]);
    h.receive("audio", { pcm: [2, 3] });
    expect(h.pcm()).toEqual([[1, 2]]);
    h.receive("audio", { pcm: [4] });
    expect(h.pcm()).toEqual([[1, 2], [3, 4]]);

    await h.engine.onDone("ctx1");
    expect(h.sent).toContainEqual(JSON.stringify({ op: "finish" }));
    expect(h.ends()).toHaveLength(0);
    h.receive("done");
    expect(h.ends()).toHaveLength(1);
  });

  it("reports no failure when a reply ends after the call was closed", async () => {
    const h = harness(new SingleProtocol());
    await h.engine.onText("a", "ctx1");
    await h.engine.close();
    await h.engine.onText("b", "ctx1");
    await h.engine.onDone("ctx1");
    expect(h.errors()).toEqual([]);
  });

  it("emits tts.end immediately on a provider context_end, with no prior tts.done", async () => {
    const h = harness(new SingleProtocol());
    await h.engine.onText("a", "ctxCE");
    h.receive("end");
    expect(h.ends()).toHaveLength(1);
  });

  it("drops audio after interrupt and sends the cancel frame", async () => {
    const h = harness(new SingleProtocol());
    await h.engine.onText("a", "ctxC");
    await h.engine.onInterrupt();
    expect(h.sent).toContainEqual(JSON.stringify({ op: "clear" }));
    h.receive("audio", { pcm: [1, 2] });
    expect(h.audio()).toHaveLength(0);
  });
});

describe("TtsEngine — multiplex (epsilon-shape)", () => {
  it("emits tts.end only after every per-request key for a context completes", async () => {
    const h = harness(new MultiplexProtocol());
    await h.engine.onText("a", "ctxM");
    await h.engine.onText("b", "ctxM");
    expect(h.sent).toHaveLength(2);

    await h.engine.onDone("ctxM");
    expect(h.ends()).toHaveLength(0);
    h.receive("done", { key: "ctxM:0" });
    expect(h.ends()).toHaveLength(0);
    h.receive("done", { key: "ctxM:1" });
    expect(h.ends()).toHaveLength(1);
  });

  it("attributes audio per request key independently", async () => {
    const h = harness(new MultiplexProtocol());
    await h.engine.onText("a", "ctxM");
    await h.engine.onText("b", "ctxM");
    h.receive("audio", { key: "ctxM:0", pcm: [1, 2] });
    h.receive("audio", { key: "ctxM:1", pcm: [3, 4] });
    expect(h.audio().map((p) => p["contextId"])).toEqual(["ctxM", "ctxM"]);
  });
});

describe("TtsEngine — finish-timeout inactivity watchdog", () => {
  const EPS = 500;

  async function flushedTurn(contextId: string) {
    const h = harness(new SingleProtocol());
    await h.engine.onText("a", contextId);
    await h.engine.onDone(contextId);
    expect(h.ends()).toHaveLength(0);
    return h;
  }

  it("does not end while audio keeps arriving after flush (even past finishTimeoutMs total)", async () => {
    const h = await flushedTurn("ctxStream");
    const chunks = [[1, 2], [3, 4], [5, 6]];
    for (const [i, pcm] of chunks.entries()) {
      if (i > 0) h.timer.advance(FINISH_MS - EPS);
      h.receive("audio", { pcm });
      expect(h.ends()).toHaveLength(0);
    }

    expect(h.pcm()).toEqual(chunks);
    expect(h.timedOut()).toBe(false);
    h.receive("done");
    expect(h.ends()).toHaveLength(1);
  });

  it("still fires finish-timeout after finishTimeoutMs of silence post-flush (wedged provider)", async () => {
    const h = await flushedTurn("ctxWedge");
    h.timer.advance(FINISH_MS - 1);
    expect(h.ends()).toHaveLength(0);

    h.timer.advance(1);
    expect(h.ends()).toHaveLength(1);
    expect(h.timedOut()).toBe(true);
  });

  it("ends at once when the protocol reports the audio was already delivered before the finish", async () => {
    class DrainedProtocol extends SingleProtocol {
      override encodeFinish(): SocketData[] {
        return [];
      }
      finishRequested(key: AttributionKey): WireEvent[] {
        return [{ type: "context_end", key }];
      }
    }
    const h = harness(new DrainedProtocol());
    await h.engine.onText("a", "ctxDrained");
    h.receive("audio", { pcm: [1, 2] });
    await h.engine.onDone("ctxDrained");
    h.timer.advance(FINISH_MS * 2);
    expect(h.ends()).toHaveLength(1);
    expect(h.timedOut()).toBe(false);
  });

  it("ends immediately on natural context_end even if finish-timeout is armed", async () => {
    const h = await flushedTurn("ctxNatural");
    h.receive("end");
    expect(h.ends()).toHaveLength(1);
    h.timer.advance(FINISH_MS * 2);
    expect(h.ends()).toHaveLength(1);
    expect(h.timedOut()).toBe(false);
  });
});

describe("TtsEngine — failures", () => {
  it("maps a provider error frame to a categorized tts.error", async () => {
    const h = harness(new SingleProtocol());
    await h.engine.onText("a", "ctxE");
    h.receive("err", { key: "session", msg: "provider boom" });
    const errors = h.errors();
    expect(errors).toHaveLength(1);
    expect((errors[0]!["cause"] as Error).message).toBe("provider boom");
    expect(typeof errors[0]!["isRecoverable"]).toBe("boolean");
  });

  it("reports a failed request once, even when the provider also rejects its closing message", async () => {
    const h = harness(new MultiplexProtocol());
    await h.engine.onText("a", "ctxBusy");
    await h.engine.onDone("ctxBusy");
    h.receive("err", { key: "ctxBusy:0", msg: "status 429" });
    h.receive("err", { key: "ctxBusy:0", msg: "status 400" });
    expect(h.errors().map((e) => (e["cause"] as Error).message)).toEqual(["status 429"]);
    expect(h.ends()).toHaveLength(1);
  });

  it("treats a decode throw as fatal and fails all active contexts", async () => {
    const h = harness(new SingleProtocol());
    await h.engine.onText("a", "ctxF");
    h.receive("boom");
    expect(h.errors().some((e) => e["contextId"] === "ctxF")).toBe(true);
  });

  it("emits tts.error and does not leave the context active when a send fails", async () => {
    const h = harness(new SingleProtocol(), { sendThrows: true });
    await h.engine.onText("a", "ctxSend");
    expect(h.errors().some((e) => e["contextId"] === "ctxSend")).toBe(true);
    await h.engine.onDone("ctxSend");
    expect(h.ends().some((e) => e["contextId"] === "ctxSend")).toBe(true);
  });

  it("fails active contexts on connection loss", async () => {
    const h = harness(new MultiplexProtocol());
    await h.engine.onText("a", "ctxG");
    h.engine.onConnectionLost(new Error("dropped"));
    expect(h.errors().some((e) => e["contextId"] === "ctxG")).toBe(true);
  });

  it("does not error a cancelled context when the connection then drops (barge-in race)", async () => {
    const h = harness(new MultiplexProtocol());
    await h.engine.onText("a", "ctxCancelled");
    await h.engine.onInterrupt();
    h.engine.onConnectionLost(new Error("dropped"));
    expect(h.errors().some((e) => e["contextId"] === "ctxCancelled")).toBe(false);
  });
});
