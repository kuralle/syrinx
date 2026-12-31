import { describe, expect, it, onTestFinished } from "vitest";

import type { RealtimeEvent } from "@kuralle-syrinx/realtime";
import type { ManagedSocket, SocketData } from "@kuralle-syrinx/ws";

import { bytesToBase64, fromGrokRealtime } from "./from-grok-realtime.js";
import { waitUntil, type JsonMessage } from "./test-helpers.js";

type GrokConfig = Omit<Parameters<typeof fromGrokRealtime>[0], "apiKey" | "socketFactory">;

function createAdapter(config: GrokConfig = {}) {
  const sent: JsonMessage[] = [];
  let messageHandler: (data: SocketData, isBinary: boolean) => void = () => {};
  const socket: ManagedSocket = {
    isOpen: true,
    send: (data) => sent.push(JSON.parse(data as string) as JsonMessage),
    keepAlivePing: () => {},
    verify: async () => true,
    dispose: () => {},
    onOpen: (handler) => queueMicrotask(handler),
    onMessage: (handler) => {
      messageHandler = handler;
    },
    onClose: () => {},
    onError: () => {},
  };
  const adapter = fromGrokRealtime({
    apiKey: "test-key",
    socketFactory: () => socket,
    url: () => "wss://example.test/realtime?model=grok-voice-latest",
    ...config,
  });
  onTestFinished(() => adapter.close());
  const inject = (message: JsonMessage): void => messageHandler(JSON.stringify(message), false);
  return { adapter, sent, sentTypes: () => sent.map((message) => message["type"]), inject };
}

async function openAdapter(config: GrokConfig = {}) {
  const harness = createAdapter(config);
  const opened = harness.adapter.open(new AbortController().signal);
  await waitUntil(() => harness.sent.length > 0);
  harness.inject({ type: "session.updated" });
  await opened;
  return harness;
}

async function collectEvents(events: AsyncIterable<RealtimeEvent>, max: number): Promise<RealtimeEvent[]> {
  const out: RealtimeEvent[] = [];
  for await (const event of events) {
    out.push(event);
    if (out.length >= max) break;
  }
  return out;
}

describe("fromGrokRealtime", () => {
  it("sends session.update and client control messages, holding response.create until a cancelled response ends", async () => {
    const lookup = {
      name: "lookup",
      description: "Look up facts.",
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    };
    const { adapter, sent, inject } = await openAdapter({
      voice: "eve",
      instructions: "Be concise.",
      turnDetection: { type: "server_vad" },
      tools: [lookup],
    });
    expect(sent).toEqual([
      {
        type: "session.update",
        session: {
          voice: "eve",
          instructions: "Be concise.",
          turn_detection: { type: "server_vad" },
          tools: [{ type: "function", ...lookup }],
          audio: {
            input: { format: { type: "audio/pcm", rate: 24000 } },
            output: { format: { type: "audio/pcm", rate: 24000 }, voice: "eve" },
          },
        },
      },
    ]);

    const pcm = new Uint8Array([0, 1, 2, 3]);
    adapter.sendAudio(pcm);
    inject({ type: "response.created" });
    inject({ type: "response.output_item.added", item: { type: "message", id: "item_1" } });
    adapter.cancelResponse(420);
    adapter.injectToolResult("call_abc", "result text");
    const beforeDone = [
      { type: "input_audio_buffer.append", audio: bytesToBase64(pcm) },
      { type: "response.cancel" },
      { type: "conversation.item.truncate", item_id: "item_1", content_index: 0, audio_end_ms: 420 },
      {
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: "call_abc", output: "result text" },
      },
    ];
    expect(sent.slice(1)).toEqual(beforeDone);

    inject({ type: "response.done", response: {} });
    expect(sent.slice(1)).toEqual([...beforeDone, { type: "response.create" }]);
  });

  it("normalizes provider server events into RealtimeEvent", async () => {
    const { adapter, inject } = await openAdapter();
    const audioBytes = new Uint8Array([9, 100, 200, 255]);
    inject({ type: "response.created" });
    inject({ type: "response.output_audio.delta", delta: bytesToBase64(audioBytes) });
    inject({ type: "conversation.item.input_audio_transcription.updated", transcript: "hello there" });
    inject({ type: "response.output_audio_transcript.delta", delta: "Sure, " });
    inject({ type: "response.output_audio_transcript.done", transcript: "Sure, I can help." });
    inject({
      type: "response.done",
      response: {
        output: [
          { type: "function_call", call_id: "call_123", name: "lookup", arguments: JSON.stringify({ q: "hours" }) },
        ],
      },
    });

    expect(await collectEvents(adapter.events, 7)).toEqual([
      { type: "response_started" },
      { type: "audio", pcm16: audioBytes, sampleRateHz: 24000 },
      { type: "transcript", role: "user", text: "hello there", final: true },
      { type: "transcript", role: "assistant", text: "Sure, ", final: false },
      { type: "transcript", role: "assistant", text: "Sure, I can help.", final: true },
      { type: "tool_call", toolId: "call_123", toolName: "lookup", args: { q: "hours" } },
      { type: "response_done" },
    ]);
  });

  it("B1: does not send response.create while response is active (direct inject without cancel)", async () => {
    const { adapter, sentTypes, inject } = await openAdapter();
    inject({ type: "response.created" });
    adapter.injectToolResult("call_xyz", "inline result");
    expect(sentTypes()).toContain("conversation.item.create");
    expect(sentTypes()).not.toContain("response.create");

    inject({ type: "response.done", response: {} });
    expect(sentTypes()).toContain("response.create");
  });

  it("exposes Grok capability flags", () => {
    const { adapter } = createAdapter({ inputRateHz: 16000, outputRateHz: 16000 });
    expect(adapter.caps).toEqual({
      inputSampleRateHz: 16000,
      outputSampleRateHz: 16000,
      supportsConcurrentToolAudio: false,
      supportsTruncate: true,
      emitsServerSpeechStarted: false,
    });
  });

  it("cfg-flex: formats, transcription, temperature, modalities, toolChoice, sessionConfig reach session.update", async () => {
    const { sent } = await openAdapter({
      inputAudioFormat: { type: "audio/pcmu", rate: 8000 },
      outputAudioFormat: { type: "audio/pcmu", rate: 8000 },
      inputTranscription: { model: "grok-asr" },
      temperature: 0.55,
      modalities: ["audio", "text"],
      toolChoice: "required",
      sessionConfig: { speed: 1.05, custom_field: "x" },
    });

    const session = sent[0]!["session"] as Record<string, unknown>;
    expect(session["temperature"]).toBe(0.55);
    expect(session["output_modalities"]).toEqual(["audio", "text"]);
    expect(session["tool_choice"]).toBe("required");
    expect(session["speed"]).toBe(1.05);
    expect(session["custom_field"]).toBe("x");
    expect(session["turn_detection"]).toEqual({ type: "server_vad" });
    expect(session["voice"]).toBe("eve");
    const audio = session["audio"] as {
      input: Record<string, unknown>;
      output: Record<string, unknown>;
    };
    expect(audio.input["format"]).toEqual({ type: "audio/pcmu", rate: 8000 });
    expect(audio.input["transcription"]).toEqual({ model: "grok-asr" });
    expect(audio.output["format"]).toEqual({ type: "audio/pcmu", rate: 8000 });
  });
});
