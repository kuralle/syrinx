import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { PipelineBusImpl, type ConversationMetricPacket, type SttErrorPacket } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

import { createProviderServer, delay, startBus, waitFor, waitUntil, type ProviderScript } from "./test-helpers.js";
import { DeepgramSTTPlugin } from "./stt.js";

const EXTERNAL_ENDPOINTING = { emit_eos_on_final: false, finalize_on_speech_final: false };
const FINALIZE_TIMEOUT = "Deepgram STT Finalize timed out before speech_final/from_finalize confirmation";

function transcript(text: string, confidence: number, flags: Record<string, unknown> = {}): string {
  return JSON.stringify({
    is_final: true,
    speech_final: false,
    channel: { alternatives: [{ transcript: text, confidence }] },
    ...flags,
  });
}

function onFinalize(respond: (socket: WebSocket) => void): ProviderScript["control"] {
  return (socket, message) => {
    if (message["type"] === "Finalize") respond(socket);
  };
}

function metricNames(metrics: ConversationMetricPacket[]): string[] {
  return metrics.map((metric) => metric.name);
}

function finalizeTimeouts(errors: SttErrorPacket[]): SttErrorPacket[] {
  return errors.filter((error) => error.cause.message.includes("Finalize timed out"));
}

async function startStt(script: ProviderScript = {}, config: Record<string, unknown> = {}) {
  const server = await createProviderServer("/listen", script);
  const plugin = new DeepgramSTTPlugin();
  const { bus, stop } = startBus(plugin);
  const packets = {
    interims: collectPackets(bus, "stt.interim"),
    partials: collectPackets(bus, "stt.partial"),
    finals: collectPackets(bus, "stt.result"),
    errors: collectPackets(bus, "stt.error"),
    usage: collectPackets(bus, "usage.recorded"),
    metrics: collectPackets(bus, "metric.conversation"),
    turnCompletes: collectPackets(bus, "eos.turn_complete"),
    speechStarts: collectPackets(bus, "vad.speech_started"),
    flushes: collectPackets(bus, "stt.finalize_status"),
  };
  await plugin.initialize(bus, {
    api_key: "test",
    endpoint_url: server.endpointUrl,
    sample_rate: 16000,
    ...config,
  });
  const sendAudio = (contextId: string, audio = new Uint8Array(640)): void => {
    pushPacket(bus, "stt.audio", contextId, { audio });
  };
  return { ...packets, server, bus, plugin, stop, sendAudio };
}

describe("DeepgramSTTPlugin", () => {
  it.each(["mulaw", "alaw"] as const)("declares and streams %s caller audio untouched", async (encoding) => {
    const { bus, plugin, server, usage, metrics } = await startStt(
      { audio: (socket) => socket.send(transcript("hi", 0.9, { speech_final: true })) },
      { encoding, sample_rate: 8000 },
    );
    expect(plugin.audioCapabilities).toEqual({
      supportedInputFormats: [{ encoding, sampleRateHz: 8000, channels: 1 }],
    });
    const audio = Uint8Array.from({ length: 159 }, (_, i) => i);
    pushPacket(bus, "stt.audio", "turn-1", { audio, encoding });
    await waitFor(usage);

    expect(server.urls[0]).toContain(`encoding=${encoding}&sample_rate=8000`);
    expect(server.audio).toEqual([audio]);
    expect(usage[0]?.audioSeconds).toBeCloseTo(159 / 8000, 6);
    const durations = metrics
      .filter((metric) => metric.value.includes('"durationMs"'))
      .map((metric) => (JSON.parse(metric.value) as { durationMs: number }).durationMs);
    expect(durations).toContain(20);
  });

  it("refuses an encoding it cannot receive", async () => {
    await expect(
      new DeepgramSTTPlugin().initialize(new PipelineBusImpl(), { api_key: "test", encoding: "opus" }),
    ).rejects.toThrow(/must be linear16, mulaw or alaw, got opus/);
  });

  it("emits stt.partial with word timings alongside unchanged stt.interim", async () => {
    const words = [
      { word: "hello", start: 0.12, end: 0.48, confidence: 0.95 },
      { word: "there", start: 0.5, end: 0.82, confidence: 0.88 },
    ];
    const { interims, partials, sendAudio } = await startStt({
      audio: (socket) =>
        socket.send(JSON.stringify({
          is_final: false,
          channel: { alternatives: [{ transcript: "hello there", confidence: 0.91, words }] },
        })),
    });
    sendAudio("turn-1");
    await waitFor(partials);

    expect(interims).toEqual([
      expect.objectContaining({ kind: "stt.interim", contextId: "turn-1", text: "hello there" }),
    ]);
    expect(partials).toEqual([
      expect.objectContaining({
        kind: "stt.partial",
        contextId: "turn-1",
        text: "hello there",
        wordTimings: [
          { word: "hello", startMs: 120, endMs: 480, confidence: 0.95 },
          { word: "there", startMs: 500, endMs: 820, confidence: 0.88 },
        ],
      }),
    ]);
  });

  it("uses provider KeepAlive while idle and CloseStream on shutdown", async () => {
    const { server, stop } = await startStt({}, { keep_alive_interval_ms: 10 });
    const types = (): unknown[] => server.control.map((message) => message["type"]);
    await waitFor(server.control);
    await stop();
    await waitUntil(() => types().includes("CloseStream"), 50);

    expect(types()).toContain("KeepAlive");
    expect(types().at(-1)).toBe("CloseStream");
  });

  it("emits provider-final segments immediately while still allowing explicit finalization", async () => {
    const { server, plugin, finals, metrics, sendAudio } = await startStt(
      {
        audio: (socket) => socket.send(transcript("premature", 0.8, { speech_final: true })),
        control: onFinalize((socket) => {
          socket.send(transcript("partial", 0.7));
          setTimeout(() => socket.send(transcript("confirmed", 0.95, { from_finalize: true })), 5);
        }),
      },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 0 },
    );
    sendAudio("turn-1");
    await delay(30);
    const premature = expect.objectContaining({
      kind: "stt.result",
      contextId: "turn-1",
      text: "premature",
      confidence: 0.8,
    });
    expect(finals).toEqual([premature]);

    plugin.forceFinalize("turn-1");
    await delay(30);
    expect(finals).toEqual([
      premature,
      expect.objectContaining({ contextId: "turn-1", text: "partial", confidence: 0.7 }),
      expect.objectContaining({ contextId: "turn-1", text: "confirmed", confidence: 0.95 }),
    ]);
    expect(server.control.filter((message) => message["type"] === "Finalize")).toHaveLength(1);
    expect(metrics).toContainEqual(expect.objectContaining({
      name: "stt_provider_finalize_requested",
      contextId: "turn-1",
      value: expect.stringContaining("\"bytes\":640"),
    }));
  });

  it("completes a wedged turn via UtteranceEnd when speech_final never fires (noisy-line backstop)", async () => {
    const { turnCompletes, sendAudio } = await startStt(
      {
        audio: (socket) => {
          socket.send(transcript("book a room", 0.9));
          setTimeout(() => socket.send(JSON.stringify({ type: "UtteranceEnd", last_word_end: 1.2 })), 5);
        },
      },
      { utterance_end_ms: 1000 },
    );
    sendAudio("turn-1");
    await delay(40);

    expect(turnCompletes).toEqual([expect.objectContaining({ text: "book a room", contextId: "turn-1" })]);
  });

  it.each([
    ["when a turn completes", "turn-usage", { speech_final: true }, {}],
    ["even under smart-turn endpointing (no speech_final)", "turn-smartturn", {}, EXTERNAL_ENDPOINTING],
  ])("emits usage.recorded with stage stt and audioSeconds %s", async (_name, contextId, flags, config) => {
    const { usage, sendAudio } = await startStt(
      { audio: (socket) => socket.send(transcript("account number please", 0.95, flags)) },
      { model: "nova-3", ...config },
    );
    sendAudio(contextId);
    await waitFor(usage);

    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId,
        stage: "stt",
        provider: "deepgram",
        model: "nova-3",
        audioSeconds: 0.02,
      }),
    ]);
  });

  it("bills each is_final segment's audio delta once (multi-segment turn sums, no double-count)", async () => {
    const texts = ["one", "one two"];
    const { usage, sendAudio } = await startStt(
      { audio: (socket) => socket.send(transcript(texts.shift() ?? "", 0.9)) },
      { model: "nova-3", emit_eos_on_final: false },
    );
    sendAudio("turn-multi", new Uint8Array(320));
    await waitFor(usage);
    sendAudio("turn-multi", new Uint8Array(320));
    await waitFor(usage, 2);

    const total = usage.reduce((sum, u) => sum + (u.audioSeconds ?? 0), 0);
    expect(total).toBeCloseTo(0.02, 6);
  });

  it("emits trailing provider-final segments after Pipecat requests finalize", async () => {
    const { plugin, finals, sendAudio } = await startStt(
      {
        audio: (socket) => socket.send(transcript("first phrase", 0.8)),
        control: onFinalize((socket) => {
          setTimeout(() => socket.send(transcript("trailing phrase", 0.9, { speech_final: true })), 10);
        }),
      },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 100 },
    );
    const first = expect.objectContaining({ contextId: "turn-2", text: "first phrase", confidence: 0.8 });
    sendAudio("turn-2");
    await waitFor(finals);
    expect(finals).toEqual([first]);

    plugin.forceFinalize("turn-2");
    await waitFor(finals, 2);
    expect(finals).toEqual([
      first,
      expect.objectContaining({ contextId: "turn-2", text: "trailing phrase", confidence: 0.9 }),
    ]);
  });

  it.each([
    [
      "turns malformed provider messages into STT errors instead of dropping them",
      "{not-json",
      { isRecoverable: false },
      "Deepgram STT provider sent malformed JSON",
    ],
    [
      "surfaces Deepgram provider error frames as STT errors",
      JSON.stringify({
        type: "Error",
        code: "FAILED_TO_START_LISTENING",
        description: "Failed to open the listen connection.",
        request_id: "req-1",
      }),
      {},
      "FAILED_TO_START_LISTENING",
    ],
  ])("%s", async (_name, frame, fields, message) => {
    const { errors, sendAudio } = await startStt({ audio: (socket) => socket.send(frame) });
    sendAudio("turn-error");
    await waitFor(errors);

    expect(errors).toEqual([
      expect.objectContaining({
        ...fields,
        kind: "stt.error",
        contextId: "turn-error",
        component: "stt",
        cause: expect.objectContaining({ message: expect.stringContaining(message) }),
      }),
    ]);
  });

  it("surfaces unexpected Deepgram websocket close frames as STT errors", async () => {
    const { errors, sendAudio } = await startStt({ audio: (socket) => socket.close(1011, "NET-0000") });
    sendAudio("turn-close");
    await waitFor(errors);

    expect(errors).toContainEqual(expect.objectContaining({
      kind: "stt.error",
      contextId: "turn-close",
      component: "stt",
      isRecoverable: true,
      cause: expect.objectContaining({ message: expect.stringContaining("code=1011 reason=NET-0000") }),
    }));
  });

  it("discards unconfirmed provider transcript state across recoverable websocket reconnect", async () => {
    const { server, finals, metrics, sendAudio } = await startStt({
      audio: (socket, connection) => {
        if (connection > 1) {
          socket.send(transcript("fresh after reconnect", 0.9, { speech_final: true }));
          return;
        }
        socket.send(transcript("stale pre reconnect", 0.8));
        socket.close(1011, "NET-0000");
      },
    });
    sendAudio("turn-before-reconnect");
    await waitFor(server.sockets, 2);
    sendAudio("turn-after-reconnect");
    await waitFor(finals, 2);

    expect(finals).toEqual([
      expect.objectContaining({ contextId: "turn-before-reconnect", text: "stale pre reconnect" }),
      expect.objectContaining({ contextId: "turn-after-reconnect", text: "fresh after reconnect" }),
    ]);
    expect(metrics).toContainEqual(expect.objectContaining({
      name: "stt_provider_reconnect_discarded_state",
      contextId: "turn-before-reconnect",
    }));
  });

  it("does not bill usage when no audio was successfully sent before finalize", async () => {
    const { bus, plugin, usage, metrics } = await startStt(
      {},
      { provider_finalize_timeout_ms: 0, emit_eos_on_final: false },
    );
    pushPacket(bus, "turn.change", "turn-unsent");
    plugin.forceFinalize("turn-unsent");
    await waitFor(metrics);

    expect(usage).toHaveLength(0);
    expect(metrics).toContainEqual(expect.objectContaining({
      name: "stt_provider_finalize_requested",
      contextId: "turn-unsent",
      value: expect.stringContaining("\"bytes\":0"),
    }));
  });

  it("times out interim-only provider text when Finalize is not confirmed", async () => {
    const { plugin, finals, errors, metrics, sendAudio } = await startStt(
      { audio: (socket) => socket.send(transcript("unconfirmed segment", 0.8, { is_final: false })) },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 10 },
    );
    sendAudio("turn-unconfirmed");
    await delay(20);
    plugin.forceFinalize("turn-unconfirmed");
    await waitFor(errors);

    expect(finals).toHaveLength(0);
    expect(errors).toEqual([
      expect.objectContaining({
        kind: "stt.error",
        contextId: "turn-unconfirmed",
        isRecoverable: true,
        cause: expect.objectContaining({ message: FINALIZE_TIMEOUT }),
      }),
    ]);
    expect(metrics).toContainEqual(expect.objectContaining({
      name: "stt_provider_finalize_timeout",
      contextId: "turn-unconfirmed",
      value: expect.stringContaining("\"bytes\":640"),
    }));
  });

  it("emits provider is_final text without waiting for speech_final or explicit Finalize confirmation", async () => {
    const { plugin, finals, errors, metrics, sendAudio } = await startStt(
      { audio: (socket) => socket.send(transcript("released provider text", 0.87)) },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 10 },
    );
    sendAudio("turn-is-final");
    await waitFor(finals);
    plugin.forceFinalize("turn-is-final");
    await delay(30);

    expect(finals).toEqual([
      expect.objectContaining({
        kind: "stt.result",
        contextId: "turn-is-final",
        text: "released provider text",
        confidence: 0.87,
        provider: expect.objectContaining({
          name: "deepgram",
          speechFinal: false,
          fromFinalize: false,
          finalizeRequested: false,
        }),
      }),
    ]);
    expect(errors).toHaveLength(0);
    expect(metricNames(metrics)).not.toContain("stt_provider_finalize_timeout");
  });

  it("correlates a pending Finalize response to the requested context across turn.change", async () => {
    const { bus, plugin, finals, errors, metrics, usage, sendAudio } = await startStt(
      {
        control: onFinalize((socket) => {
          setTimeout(() => socket.send(transcript("old turn flushed", 0.91, { from_finalize: true })), 5);
        }),
      },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 25 },
    );
    sendAudio("turn-old");
    await delay(5);
    plugin.forceFinalize("turn-old");
    pushPacket(bus, "turn.change", "turn-new", { previousContextId: "turn-old", reason: "websocket_audio_turn" });
    await waitFor(finals);
    await delay(35);

    expect(finals).toEqual([
      expect.objectContaining({
        kind: "stt.result",
        contextId: "turn-old",
        text: "old turn flushed",
        provider: expect.objectContaining({ fromFinalize: true, finalizeRequested: true }),
      }),
    ]);
    expect(errors).toHaveLength(0);
    expect(metricNames(metrics)).not.toContain("stt_provider_finalize_timeout");
    expect(usage).toEqual([
      expect.objectContaining({ stage: "stt", contextId: "turn-old", audioSeconds: 0.02 }),
    ]);
  });

  it("keeps Finalize response correlation after already released final text crosses turn.change", async () => {
    const { bus, plugin, finals, errors, metrics, sendAudio } = await startStt(
      {
        audio: (socket) => socket.send(transcript("old released text", 0.88)),
        control: onFinalize((socket) => {
          setTimeout(() => socket.send(transcript("old finalize tail", 0.93, { from_finalize: true })), 5);
        }),
      },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 25 },
    );
    sendAudio("turn-old");
    await waitFor(finals);
    plugin.forceFinalize("turn-old");
    pushPacket(bus, "turn.change", "turn-new", { previousContextId: "turn-old", reason: "websocket_audio_turn" });
    await waitFor(finals, 2);
    await delay(35);

    expect(finals).toEqual([
      expect.objectContaining({ contextId: "turn-old", text: "old released text" }),
      expect.objectContaining({
        contextId: "turn-old",
        text: "old finalize tail",
        provider: expect.objectContaining({ fromFinalize: true, finalizeRequested: true }),
      }),
    ]);
    expect(errors).toHaveLength(0);
    expect(metricNames(metrics)).not.toContain("stt_provider_finalize_timeout");
  });

  it.each<[string, ProviderScript["control"]]>([
    ["answered with words", onFinalize((socket) => socket.send(transcript("Anxiety management.", 0.95, { from_finalize: true })))],
    ["answered with silence", onFinalize((socket) => socket.send(transcript("", 0, { from_finalize: true })))],
    ["never answered", undefined],
    ["cut off by a dropped connection", onFinalize((socket) => socket.close(1011, "gone"))],
  ])("reports a flush as pending, then settled when it is %s", async (_name, control) => {
    const { bus, flushes, sendAudio } = await startStt(
      { ...(control ? { control } : {}) },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 30 },
    );
    const order: string[] = [];
    bus.on("stt.result", (packet) => void order.push((packet as { text: string }).text));
    bus.on("stt.finalize_status", (packet) => void order.push((packet as { status: string }).status));
    sendAudio("turn-1");
    pushPacket(bus, "stt.finalize", "turn-1");
    await waitFor(flushes, 2);

    const words = order.filter((step) => step === "Anxiety management.");
    expect(order).toEqual(["pending", ...words, "settled"]);
    expect(flushes.map(({ contextId }) => contextId)).toEqual(["turn-1", "turn-1"]);
  });

  it("still hears the caller after a flush of silence is confirmed with an empty transcript", async () => {
    const heard = ["", "Move my appointment."];
    const { bus, finals, errors, sendAudio } = await startStt(
      {
        audio: (socket) => socket.send(transcript(heard.shift() ?? "", 0.95)),
        control: onFinalize((socket) => socket.send(transcript("", 0, { from_finalize: true }))),
      },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 30 },
    );
    sendAudio("turn-1");
    pushPacket(bus, "stt.finalize", "turn-1");
    await delay(80);
    sendAudio("turn-1");
    await waitFor(finals);

    expect(finals).toEqual([expect.objectContaining({ contextId: "turn-1", text: "Move my appointment." })]);
    expect(errors).toEqual([]);
  });

  it("completes the turn when the flush adds nothing to what was already heard", async () => {
    const { bus, turnCompletes, errors, finals, sendAudio } = await startStt(
      {
        audio: (socket) => socket.send(transcript("Move my appointment.", 0.95)),
        control: onFinalize((socket) => socket.send(transcript("", 0, { from_finalize: true }))),
      },
      { provider_finalize_timeout_ms: 30 },
    );
    sendAudio("turn-1");
    await waitFor(finals);
    pushPacket(bus, "stt.finalize", "turn-1");
    await delay(80);

    expect(turnCompletes).toEqual([expect.objectContaining({ contextId: "turn-1", text: "Move my appointment." })]);
    expect(errors).toEqual([]);
  });

  it("keeps the live connection after a single unconfirmed Finalize timeout", async () => {
    let confirm = false;
    const { server, plugin, finals, errors, sendAudio } = await startStt(
      {
        audio: (socket) => {
          const text = confirm ? "fresh confirmed text" : "stale interim";
          socket.send(transcript(text, 0.9, { is_final: confirm, speech_final: confirm }));
        },
      },
      { provider_finalize_timeout_ms: 10 },
    );
    sendAudio("turn-stale");
    await delay(20);
    plugin.forceFinalize("turn-stale");
    await waitFor(errors);

    expect(errors).toHaveLength(1);
    expect(server.sockets).toHaveLength(1);
    expect(server.sockets[0]?.readyState).toBe(server.sockets[0]?.OPEN);

    confirm = true;
    sendAudio("turn-fresh");
    await waitFor(finals);

    expect(server.sockets).toHaveLength(1);
    expect(finals).toEqual([
      expect.objectContaining({ contextId: "turn-fresh", text: "fresh confirmed text" }),
    ]);
  });

  it("reconnects only after consecutive unconfirmed Finalize timeouts", async () => {
    const { server, plugin, finals, errors, sendAudio } = await startStt(
      {
        audio: (socket, connection) => {
          const confirm = connection > 1;
          const text = confirm ? "fresh confirmed text" : "wedged interim";
          socket.send(transcript(text, 0.9, { is_final: confirm, speech_final: confirm }));
        },
      },
      { provider_finalize_timeout_ms: 10, finalize_reset_threshold: 2 },
    );
    sendAudio("turn-1");
    await delay(20);
    plugin.forceFinalize("turn-1");
    await waitFor(errors);
    expect(server.sockets).toHaveLength(1);

    sendAudio("turn-2");
    await delay(20);
    plugin.forceFinalize("turn-2");
    await waitFor(errors, 2);
    await waitFor(server.sockets, 2);
    expect(server.sockets[0]?.readyState).toBe(server.sockets[0]?.CLOSED);

    sendAudio("turn-fresh");
    await waitFor(finals);
    expect(finals).toEqual([
      expect.objectContaining({ contextId: "turn-fresh", text: "fresh confirmed text" }),
    ]);
  });

  it("clears the consecutive-timeout counter across a real socket reconnect", async () => {
    const { server, plugin, errors, sendAudio } = await startStt(
      { audio: (socket) => socket.send(transcript("unconfirmed", 0.8)) },
      { provider_finalize_timeout_ms: 10, finalize_reset_threshold: 2 },
    );
    sendAudio("turn-before-reconnect");
    await delay(20);
    plugin.forceFinalize("turn-before-reconnect");
    await waitUntil(() => finalizeTimeouts(errors).length >= 1, 50);
    expect(server.sockets).toHaveLength(1);

    server.sockets[0]!.close(1011, "NET-0000");
    await waitFor(server.sockets, 2);
    await delay(50);

    sendAudio("turn-after-reconnect");
    await delay(20);
    plugin.forceFinalize("turn-after-reconnect");
    await waitUntil(() => finalizeTimeouts(errors).length >= 2, 50);
    await delay(60);

    expect(server.sockets).toHaveLength(2);
    expect(server.sockets[1]?.readyState).toBe(server.sockets[1]?.OPEN);
  });

  it("completes a timed-out turn from buffered text when finalize_timeout_fallback is on", async () => {
    const { plugin, finals, errors, sendAudio } = await startStt(
      { audio: (socket) => socket.send(transcript("buffered text", 0.82)) },
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 10, finalize_timeout_fallback: true },
    );
    sendAudio("turn-timeout-fallback");
    await delay(20);
    plugin.forceFinalize("turn-timeout-fallback");
    await waitFor(finals);

    expect(finals).toEqual([
      expect.objectContaining({ kind: "stt.result", contextId: "turn-timeout-fallback", text: "buffered text" }),
    ]);
    expect(finalizeTimeouts(errors)).toHaveLength(0);
  });

  it("ignores the next late provider final after timeout-fallback promotion (ignoreNext dedupe)", async () => {
    const { server, plugin, finals, sendAudio } = await startStt(
      {
        audio: (socket) => socket.send(transcript("interim only buffer", 0.8, { is_final: false })),
        control: onFinalize((socket) => {
          setTimeout(() => socket.send(transcript("late provider final", 0.99, { from_finalize: true })), 50);
        }),
      },
      { finalize_on_speech_final: false, provider_finalize_timeout_ms: 15, finalize_timeout_fallback: true },
    );
    sendAudio("turn-ignore-next");
    await delay(20);
    plugin.forceFinalize("turn-ignore-next");
    await waitFor(finals);
    await delay(80);

    expect(server.control).toContainEqual({ type: "Finalize" });
    expect(finals).toEqual([
      expect.objectContaining({ kind: "stt.result", contextId: "turn-ignore-next", text: "interim only buffer" }),
    ]);
  });

  it("discards a silence-only timed-out turn when finalize_timeout_fallback has no buffered text", async () => {
    const { plugin, finals, errors, metrics, sendAudio } = await startStt(
      {},
      { ...EXTERNAL_ENDPOINTING, provider_finalize_timeout_ms: 10, finalize_timeout_fallback: true },
    );
    sendAudio("turn-empty-discard");
    await delay(15);
    plugin.forceFinalize("turn-empty-discard");
    await waitFor(metrics, 2);

    expect(finals).toHaveLength(0);
    expect(finalizeTimeouts(errors)).toHaveLength(0);
    expect(metrics).toContainEqual(expect.objectContaining({
      name: "stt_provider_finalize_timeout_empty_discard",
      contextId: "turn-empty-discard",
    }));
  });

  it("emits stt.error for odd-length PCM16 without throwing into the bus pump", async () => {
    const { server, errors, sendAudio } = await startStt();
    sendAudio("turn-bad-pcm", new Uint8Array([1, 2, 3]));
    await waitFor(errors);

    expect(errors).toEqual([
      expect.objectContaining({
        kind: "stt.error",
        contextId: "turn-bad-pcm",
        component: "stt",
        cause: expect.objectContaining({ message: expect.stringMatching(/even number of bytes/i) }),
      }),
    ]);
    expect(server.audio).toEqual([]);
  });
});

describe("DeepgramSTTPlugin provider speech-start (vad_events)", () => {
  const speechStarted: ProviderScript = {
    connect: (socket) => socket.send(JSON.stringify({ type: "SpeechStarted", channel: [0, 1], timestamp: 0.42 })),
  };

  it("emits vad.speech_started for the current context when the provider sends SpeechStarted", async () => {
    const { bus, speechStarts } = await startStt(speechStarted, { vad_events: true });
    pushPacket(bus, "turn.change", "turn-1");
    await waitFor(speechStarts);

    expect(speechStarts[0]!.confidence).toBe(1);
  });

  it("does not emit vad.speech_started by default (opt-in for VAD-less deployments)", async () => {
    const { speechStarts, stop } = await startStt(speechStarted);
    await delay(150);
    await stop();

    expect(speechStarts).toHaveLength(0);
  });
});

describe("DeepgramSTTPlugin listen URL", () => {
  it.each<[string, Record<string, unknown>, string[], string[]]>([
    [
      "passes keyterm config as repeatable query params (nova-3 keyterm prompting)",
      { keyterm: ["Syrinx", "Kuralle Suite"] },
      ["keyterm=Syrinx", "keyterm=Kuralle+Suite"],
      [],
    ],
    [
      "defaults encoding/channels/no_delay and omits keyterm when not configured",
      {},
      ["encoding=linear16", "channels=1", "no_delay=true"],
      ["keyterm="],
    ],
    [
      "lets encoding/channels/no_delay be overridden",
      { sample_rate: 8000, encoding: "mulaw", channels: 2, no_delay: false },
      ["encoding=mulaw", "channels=2", "no_delay=false"],
      [],
    ],
    ["asks for the end of an utterance that noise hides", {}, ["utterance_end_ms=1000"], []],
    ["does not ask for it when utterance_end_ms is 0", { utterance_end_ms: 0 }, [], ["utterance_end_ms"]],
    ["does not ask for it when another component ends the turn", EXTERNAL_ENDPOINTING, [], ["utterance_end_ms"]],
    [
      "merges query_params",
      { query_params: { punctuate: true, diarize: "true", numerals: false, tag: ["voice", "prod"] } },
      ["punctuate=true", "diarize=true", "numerals=false", "tag=voice", "tag=prod"],
      [],
    ],
  ])("%s", async (_name, config, present, absent) => {
    const { server } = await startStt({}, config);
    await waitFor(server.urls);

    for (const param of present) expect(server.urls[0]).toContain(param);
    for (const param of absent) expect(server.urls[0]).not.toContain(param);
  });

  it("reconfigure replaces keyterms + endpointing + hard language and reconnects with the new URL", async () => {
    const { server, plugin } = await startStt({}, { language: "en-US", keyterm: ["Syrinx"], endpointing: 300 });
    await waitFor(server.urls);
    expect(server.urls[0]).toContain("keyterm=Syrinx");
    expect(server.urls[0]).toContain("endpointing=300");
    expect(server.urls[0]).toContain("language=en-US");

    expect(plugin.sttReconfigure).toBe(plugin);
    plugin.reconfigure({ keyterms: ["account number"], endpointingMs: 120, language: "es-ES" });
    await waitFor(server.urls, 2);

    expect(server.urls[1]).toContain("keyterm=account+number");
    expect(server.urls[1]).toContain("endpointing=120");
    expect(server.urls[1]).toContain("language=es-ES");
    expect(server.urls[1]).not.toContain("keyterm=Syrinx");
    expect(server.urls[1]).not.toContain("language=en-US");
  });

  it("reconfigure ignores Flux-only fields and does not reconnect or corrupt the Nova URL", async () => {
    const { server, plugin, stop } = await startStt({}, { keyterm: ["Syrinx"], endpointing: 300 });
    await waitFor(server.urls);
    plugin.reconfigure({ eotThreshold: 0.95, eagerEotThreshold: 0.4, eotTimeoutMs: 2000, contextText: "noop" });
    await delay(80);
    await stop();

    expect(server.urls).toHaveLength(1);
    expect(server.urls[0]).toContain("keyterm=Syrinx");
    expect(server.urls[0]).toContain("endpointing=300");
    expect(server.urls[0]).not.toContain("eot_threshold");
    expect(server.urls[0]).not.toContain("eager_eot");
  });
});
