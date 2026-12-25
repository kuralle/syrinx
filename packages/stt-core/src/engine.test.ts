import { describe, expect, it } from "vitest";
import { Route } from "@kuralle-syrinx/core";
import type { SocketData } from "@kuralle-syrinx/ws";
import { createSttEngine } from "./engine.js";
import type { SttEvent, SttWireProtocol, Transport } from "./types.js";

class FakeProtocol implements SttWireProtocol {
  ready = true;
  finalized: string[] = [];
  finalizeSent: string[] = [];
  host: { emit: (e: SttEvent) => void; reset: () => void } | null = null;
  encodeAudio = (audio: Uint8Array): readonly SocketData[] => [audio];

  isReady(): boolean {
    return this.ready;
  }

  attach(host: { emit: (e: SttEvent) => void; reset: () => void }): void {
    this.host = host;
  }

  onFinalizeSent(contextId: string): void {
    this.finalizeSent.push(contextId);
  }

  encodeFinalize(contextId: string): SocketData[] {
    this.finalized.push(contextId);
    return [finalizeFrame(contextId)];
  }

  encodeClose(): SocketData[] {
    return [JSON.stringify({ op: "close" })];
  }

  decode(data: SocketData): SttEvent[] {
    const message = JSON.parse(data as string) as SttEvent | { type: "handshake" } | { type: "boom" };
    if (message.type === "boom") throw new Error("decode failure");
    return message.type === "handshake" ? [] : [message];
  }
}

function harness(
  opts: { emitEosOnFinal?: boolean; protocol?: FakeProtocol; ensureReady?: () => Promise<void> } = {},
) {
  const sent: SocketData[] = [];
  const pushed: Array<{ route: Route; packet: Record<string, unknown> }> = [];
  let transportReady = true;
  let resetCount = 0;
  const protocol = opts.protocol ?? new FakeProtocol();
  const transport: Transport = {
    ensureReady: opts.ensureReady ?? (async () => {}),
    send: (frame) => {
      sent.push(frame);
    },
    close: async () => {},
    get isReady() {
      return transportReady;
    },
    reset: () => {
      resetCount += 1;
    },
  };
  const engine = createSttEngine({
    protocol,
    transport,
    sink: { push: (route, packet) => pushed.push({ route, packet: packet as Record<string, unknown> }) },
    provider: { name: "fake", model: "stt" },
    emitEosOnFinal: opts.emitEosOnFinal ?? true,
    language: "en",
    format: { encoding: "pcm_s16le", sampleRateHz: 16000, channels: 1 },
    now: () => 1000,
  });
  const byKind = (kind: string) => pushed.filter((p) => p.packet["kind"] === kind).map((p) => p.packet);
  const receive = (type: string, fields: Record<string, unknown> = {}): void =>
    engine.onMessage(JSON.stringify({ type, ...fields }), false);
  return {
    engine,
    sent,
    protocol,
    receive,
    receiveFinal: (contextId: string, text: string, fields: Record<string, unknown> = {}): void =>
      receive("final", { contextId, text, ...fields }),
    resetCount: () => resetCount,
    setTransportReady: (v: boolean) => {
      transportReady = v;
    },
    byKind,
    results: () => byKind("stt.result"),
    usage: () => byKind("usage.recorded"),
    eos: () => byKind("eos.turn_complete"),
    errors: () => byKind("stt.error"),
  };
}

function usagePacket(contextId: string, audioSeconds: number): unknown {
  return expect.objectContaining({
    kind: "usage.recorded",
    contextId,
    stage: "stt",
    provider: "fake",
    model: "stt",
    audioSeconds,
  });
}

function notReadyProtocol(): FakeProtocol {
  const protocol = new FakeProtocol();
  protocol.ready = false;
  return protocol;
}

function frame(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >> 8) & 0xff]);
}

function finalizeFrame(contextId: string): string {
  return JSON.stringify({ op: "finalize", contextId });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("SttEngine", () => {
  it("emits stt.interim for an interim SttEvent", async () => {
    const h = harness();
    await h.engine.onAudio(new Uint8Array(4), "ctx-1");
    h.receive("interim", { text: "hello", contextId: "ctx-1" });
    expect(h.byKind("stt.interim")).toEqual([
      expect.objectContaining({ kind: "stt.interim", contextId: "ctx-1", text: "hello", timestampMs: 1000 }),
    ]);
  });

  it("emits stt.result for a final SttEvent", async () => {
    const h = harness();
    await h.engine.onAudio(new Uint8Array(4), "ctx-2");
    h.receiveFinal("ctx-2", "hello world", { confidence: 0.9 });
    expect(h.results()).toEqual([
      expect.objectContaining({
        kind: "stt.result",
        contextId: "ctx-2",
        text: "hello world",
        confidence: 0.9,
        language: "en",
        provider: expect.objectContaining({ name: "fake", model: "stt" }),
      }),
    ]);
  });

  it("emits usage.recorded with delta-billing across multi-segment finals (no double-count)", async () => {
    const h = harness({ emitEosOnFinal: false });
    await h.engine.onAudio(new Uint8Array(4), "ctx-bill");
    h.receiveFinal("ctx-bill", "seg one", { audioSeconds: 1.2 });
    h.receiveFinal("ctx-bill", "seg two", { audioSeconds: 2.0 });
    h.receiveFinal("ctx-bill", "seg two again", { audioSeconds: 2.0 });

    expect(h.usage()).toEqual([usagePacket("ctx-bill", 1.2), usagePacket("ctx-bill", 0.8)]);
  });

  it("bills by sent PCM bytes when final has no audioSeconds", async () => {
    const h = harness({ emitEosOnFinal: false });
    await h.engine.onAudio(new Uint8Array(640), "ctx-bytes");
    h.receiveFinal("ctx-bytes", "hello");
    expect(h.usage()).toEqual([usagePacket("ctx-bytes", 0.02)]);
  });

  it("duration-final advances the byte marker so a later no-duration final does not double-bill", async () => {
    const h = harness({ emitEosOnFinal: false });
    await h.engine.onAudio(new Uint8Array(640), "ctx-sync");
    h.receiveFinal("ctx-sync", "with offset", { audioSeconds: 1.25 });
    h.receiveFinal("ctx-sync", "no offset");
    expect(h.usage()).toEqual([usagePacket("ctx-sync", 1.25)]);

    await h.engine.onAudio(new Uint8Array(320), "ctx-sync");
    h.receiveFinal("ctx-sync", "more");
    expect(h.usage()).toEqual([usagePacket("ctx-sync", 1.25), usagePacket("ctx-sync", 0.01)]);
  });

  it.each([
    ["speech_started", {}, "vad.speech_started", { confidence: 1, timestampMs: 1000 }],
    ["partial", { text: "partial text", wordTimings: [{ word: "partial" }] }, "stt.partial", {}],
    ["eos_interim", { text: "eager" }, "eos.interim", {}],
    ["eos_retracted", {}, "eos.retracted", {}],
  ])("maps %s to its bus packet", (type, fields, kind, added) => {
    const h = harness();
    h.engine.onTurnChange("ctx-ev");
    h.receive(type, { contextId: "ctx-ev", ...fields });
    expect(h.byKind(kind)).toEqual([expect.objectContaining({ kind, contextId: "ctx-ev", ...fields, ...added })]);
  });

  it("uses encodeAudio for direct send and pending flush", async () => {
    const protocol = notReadyProtocol();
    protocol.encodeAudio = (audio) => [JSON.stringify({ op: "audio", n: audio.byteLength })];
    const h = harness({ protocol });
    await h.engine.onAudio(new Uint8Array(8), "ctx-enc");
    expect(h.sent).toHaveLength(0);
    protocol.ready = true;
    await h.engine.onAudio(new Uint8Array(4), "ctx-enc");
    expect(h.sent).toEqual([JSON.stringify({ op: "audio", n: 8 }), JSON.stringify({ op: "audio", n: 4 })]);
  });

  it.each([
    ["withholds it when emitEosOnFinal is off", false, true, []],
    [
      "emits it on a speech-final result",
      true,
      true,
      [expect.objectContaining({ kind: "eos.turn_complete", contextId: "ctx-eos", text: "done" })],
    ],
    ["withholds it on a segment final", true, false, []],
  ])("eos.turn_complete: %s", (_name, emitEosOnFinal, speechFinal, eos) => {
    const h = harness({ emitEosOnFinal });
    h.receiveFinal("ctx-eos", "done", { speechFinal });
    expect(h.eos()).toEqual(eos);
    expect(h.results()).toHaveLength(1);
  });

  it("maps decode errors to stt.error", () => {
    const h = harness();
    h.receive("boom");
    expect(h.errors()).toEqual([
      expect.objectContaining({
        kind: "stt.error",
        cause: expect.objectContaining({ message: "decode failure" }),
      }),
    ]);
  });

  it("retires billing on turn completion/interrupt, not on turn.change (bills the finalize tail after rotation)", async () => {
    const h = harness({ emitEosOnFinal: false });
    await h.engine.onAudio(new Uint8Array(640), "ctx-a");
    h.engine.onTurnChange("ctx-b");
    h.receiveFinal("ctx-a", "a tail");
    expect(h.usage()).toEqual([expect.objectContaining({ contextId: "ctx-a", audioSeconds: 0.02 })]);
    h.receiveFinal("ctx-b", "b");
    expect(h.usage()).toHaveLength(1);

    await h.engine.onAudio(new Uint8Array(320), "ctx-c");
    h.receiveFinal("ctx-c", "c", { speechFinal: true });
    expect(h.usage()).toHaveLength(2);

    await h.engine.onAudio(new Uint8Array(320), "ctx-d");
    h.engine.onInterrupt();
    h.receiveFinal("ctx-d", "gone");
    expect(h.usage()).toHaveLength(2);
  });

  it("maps turn_complete to eos.turn_complete without stt.result or usage", async () => {
    const h = harness({ emitEosOnFinal: true });
    await h.engine.onAudio(new Uint8Array(640), "ctx-tc");
    h.receiveFinal("ctx-tc", "seg");
    expect(h.results()).toHaveLength(1);
    expect(h.usage()).toHaveLength(1);
    expect(h.eos()).toHaveLength(0);

    h.receive("turn_complete", { text: "seg combined", contextId: "ctx-tc" });
    expect(h.results()).toHaveLength(1);
    expect(h.usage()).toHaveLength(1);
    expect(h.eos()).toEqual([
      expect.objectContaining({
        kind: "eos.turn_complete",
        contextId: "ctx-tc",
        text: "seg combined",
        transcripts: [],
      }),
    ]);
  });

  it("attach injects host.emit through the same funnel as decode", () => {
    const h = harness({ emitEosOnFinal: true });
    h.engine.onTurnChange("ctx-host");
    h.protocol.host!.emit({
      type: "final",
      contextId: "ctx-host",
      text: "fallback final",
      confidence: 0.5,
      speechFinal: true,
    });
    expect(h.results()).toEqual([
      expect.objectContaining({ kind: "stt.result", contextId: "ctx-host", text: "fallback final" }),
    ]);
    expect(h.eos()).toEqual([
      expect.objectContaining({ kind: "eos.turn_complete", contextId: "ctx-host", text: "fallback final" }),
    ]);
  });

  it("attach host.reset calls transport.reset", () => {
    const h = harness();
    expect(h.resetCount()).toBe(0);
    h.protocol.host!.reset();
    expect(h.resetCount()).toBe(1);
  });

  it("onFinalize calls onFinalizeSent after encodeFinalize frames are sent", async () => {
    const h = harness();
    await h.engine.onAudio(new Uint8Array(2), "ctx-ofs");
    await h.engine.onFinalize("ctx-ofs");
    expect(h.protocol.finalized).toEqual(["ctx-ofs"]);
    expect(h.protocol.finalizeSent).toEqual(["ctx-ofs"]);
    expect(h.sent).toContainEqual(finalizeFrame("ctx-ofs"));
  });

  it("sends audio accepted before a finalize ahead of it when the transport becomes ready late", async () => {
    const gate = deferred();
    let calls = 0;
    const h = harness({
      ensureReady: () => {
        calls += 1;
        return calls === 1 ? gate.promise : Promise.resolve();
      },
    });
    const audio = [h.engine.onAudio(frame(1), "ctx-order"), h.engine.onAudio(frame(2), "ctx-order")];
    const finalize = h.engine.onFinalize("ctx-order");
    await settle();
    expect(h.sent).toHaveLength(0);

    gate.resolve();
    await Promise.all([...audio, finalize]);

    expect(h.sent).toEqual([frame(1), frame(2), finalizeFrame("ctx-order")]);
  });

  it("holds a finalize until pre-handshake audio drains, preserving the accepted order", async () => {
    const protocol = notReadyProtocol();
    const h = harness({ protocol });
    await h.engine.onAudio(frame(1), "ctx-pre");
    await h.engine.onFinalize("ctx-pre");
    await h.engine.onAudio(frame(2), "ctx-pre");
    expect(h.sent).toHaveLength(0);

    protocol.ready = true;
    h.receive("handshake");

    expect(h.sent).toEqual([frame(1), finalizeFrame("ctx-pre"), frame(2)]);
    expect(protocol.finalizeSent).toEqual(["ctx-pre"]);
  });

  it("drops the oldest pre-handshake frame on overflow and reports it", async () => {
    const protocol = notReadyProtocol();
    const h = harness({ protocol });
    for (let i = 0; i < 257; i += 1) {
      await h.engine.onAudio(frame(i), "ctx-flood");
    }
    expect(h.byKind("metric.conversation")).toEqual([
      expect.objectContaining({ name: "stt.pending_audio_dropped", value: "1", contextId: "ctx-flood" }),
    ]);

    protocol.ready = true;
    h.receive("handshake");

    expect(h.sent).toHaveLength(256);
    expect(h.sent[0]).toEqual(frame(1));
    expect(h.sent.at(-1)).toEqual(frame(256));
  });

  it("keeps audio queued across a failed readiness wait and delivers it on recovery", async () => {
    let failing = true;
    const h = harness({
      ensureReady: () => (failing ? Promise.reject(new Error("WebSocket connect timeout")) : Promise.resolve()),
    });
    expect(await h.engine.onAudio(frame(1), "ctx-retry")).toBe(false);
    expect(h.errors()).toHaveLength(1);

    failing = false;
    expect(await h.engine.onAudio(frame(2), "ctx-retry")).toBe(true);

    expect(h.sent).toEqual([frame(1), frame(2)]);
  });

  it("close sends audio still waiting on readiness before the close frame", async () => {
    const gate = deferred();
    const h = harness({ ensureReady: () => gate.promise });
    void h.engine.onAudio(frame(7), "ctx-close");
    const closing = h.engine.close();
    await settle();
    gate.resolve();
    await closing;

    expect(h.sent).toEqual([frame(7), JSON.stringify({ op: "close" })]);
  });

  it("marks only speech-final results as turn-final", () => {
    const h = harness({ emitEosOnFinal: false });
    h.receiveFinal("c", "segment");
    h.receiveFinal("c", "done", { speechFinal: true });
    expect(h.results().map((r) => r["isTurnFinal"])).toEqual([false, true]);
  });

  it("onFinalize does not call onFinalizeSent when transport is not ready", async () => {
    const h = harness();
    h.setTransportReady(false);
    await h.engine.onFinalize("ctx-skip");
    expect(h.protocol.finalized).toEqual([]);
    expect(h.protocol.finalizeSent).toEqual([]);
    expect(h.sent).toHaveLength(0);
  });
});
