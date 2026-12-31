import { describe, expect, it } from "vitest";

import { CONSULT_TOOL, OPENAI_URL, openOverMockSocket, waitFor } from "./__tests__/test-helpers.js";
import {
  base64ToBytes,
  bytesToBase64,
  fromOpenAIRealtime,
  type OpenAIRealtimeOptions,
} from "./from-openai-realtime.js";

const open = (opts: Partial<OpenAIRealtimeOptions> = {}) =>
  openOverMockSocket((socketFactory) =>
    fromOpenAIRealtime({ apiKey: "test-key", socketFactory, url: () => OPENAI_URL, ...opts }),
  );

const message = (role: string, type: string, text: string) => ({
  type: "conversation.item.create",
  item: { type: "message", role, content: [{ type, text }] },
});

const toolOutput = (callId: string, output: string) => ({
  type: "conversation.item.create",
  item: { type: "function_call_output", call_id: callId, output },
});

const itemAdded = (id: string) => ({ type: "response.output_item.added", item: { type: "message", id } });

describe("fromOpenAIRealtime", () => {
  it("injects silent context as an OpenAI system conversation item", async () => {
    const { adapter, mock } = await open();
    adapter.injectContext!("Use the verified deadline.");
    expect(mock.sent.slice(1)).toEqual([message("system", "input_text", "Use the verified deadline.")]);
    await adapter.close();
  });

  it("emits exact client events, holding response.create until the cancelled response is done (B1)", async () => {
    const { adapter, mock } = await open({ tools: [CONSULT_TOOL] });
    const pcm = new Uint8Array([0, 1, 2, 3]);
    adapter.sendAudio(pcm);
    mock.inject({ type: "response.created" }, itemAdded("item_assistant_1"));
    adapter.cancelResponse(420);
    adapter.injectToolResult("call_abc", "Late Add Petition required.");

    const beforeDone = [
      {
        type: "session.update",
        session: {
          type: "realtime",
          model: "gpt-realtime-2",
          output_modalities: ["audio"],
          audio: {
            input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: { type: "semantic_vad" } },
            output: { format: { type: "audio/pcm", rate: 24000 }, voice: "marin" },
          },
          tools: [{ type: "function", ...CONSULT_TOOL }],
          tool_choice: "auto",
        },
      },
      { type: "input_audio_buffer.append", audio: bytesToBase64(pcm) },
      { type: "response.cancel" },
      { type: "conversation.item.truncate", item_id: "item_assistant_1", content_index: 0, audio_end_ms: 420 },
      toolOutput("call_abc", "Late Add Petition required."),
    ];
    expect(mock.sent).toEqual(beforeDone);

    mock.inject({ type: "response.done", response: {} });
    expect(mock.sent).toEqual([...beforeDone, { type: "response.create" }]);
  });

  it("B1: does not send response.create while response is active (direct inject without cancel)", async () => {
    const { adapter, mock } = await open();
    mock.inject({ type: "response.created" });
    adapter.injectToolResult("call_xyz", "inline result");
    expect(mock.sent.slice(1)).toEqual([toolOutput("call_xyz", "inline result")]);

    mock.inject({ type: "response.done", response: {} });
    expect(mock.sent.slice(2)).toEqual([{ type: "response.create" }]);
  });

  it("R-10: skips response.create when requiresResponseCreateAfterToolOutput is false", async () => {
    const { adapter, mock } = await open({ requiresResponseCreateAfterToolOutput: false });
    adapter.injectToolResult("call_xyz", "done");
    expect(mock.sent.slice(1)).toEqual([toolOutput("call_xyz", "done")]);
  });

  it("R-11: does not truncate stale item when new response is canceled before output_item.added", async () => {
    const { adapter, mock } = await open();
    mock.inject(
      { type: "response.created" },
      itemAdded("item_old"),
      { type: "response.done" },
      { type: "response.created" },
    );
    adapter.cancelResponse(100);
    expect(mock.sent.slice(1)).toEqual([{ type: "response.cancel" }]);
  });

  it("tells the model what was heard when it is cut off after it finished generating", async () => {
    const { adapter, mock } = await open();
    mock.inject({ type: "response.created" }, itemAdded("item_1"), { type: "response.done", response: {} });
    adapter.cancelResponse(420);
    adapter.cancelResponse(420);

    expect(mock.sent.slice(1)).toEqual([
      { type: "conversation.item.truncate", item_id: "item_1", content_index: 0, audio_end_ms: 420 },
    ]);
  });

  it("does not cut audio that a text-only model never made", async () => {
    const { adapter, mock } = await open({ modalities: ["text"] });
    mock.inject({ type: "response.created" }, itemAdded("item_1"));
    adapter.cancelResponse(420);

    expect(mock.sent.slice(1)).toEqual([{ type: "response.cancel" }]);
  });

  it("sends a typed user turn as conversation.item.create(input_text) + response.create", async () => {
    const { adapter, mock } = await open();
    adapter.sendText!("when is the late-add deadline?");
    expect(mock.sent.slice(1)).toEqual([
      message("user", "input_text", "when is the late-add deadline?"),
      { type: "response.create" },
    ]);
  });

  it("G4/WBS-4: replays resumeHistory as conversation items after session.update, without response.create", async () => {
    const resumeHistory: OpenAIRealtimeOptions["resumeHistory"] = () => [
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
    ];
    const { adapter, mock } = await open({ resumeHistory });

    expect(mock.sent).toEqual([
      expect.objectContaining({ type: "session.update" }),
      message("user", "input_text", "First question"),
      message("assistant", "text", "First answer"),
    ]);
    expect(adapter.caps.supportsNativeResume).toBeUndefined();
    expect(adapter.caps.supportsToolBehavior).toBeUndefined();
  });

  it("G4/WBS-4: replays the CURRENT resumeHistory again on reconnect (no amnesia error)", async () => {
    const history: Array<{ role: "user" | "assistant"; content: string }> = [{ role: "user", content: "Q1" }];
    const { adapter, events, mock } = await open({ resumeHistory: () => history });

    history.push({ role: "assistant", content: "A1" });
    mock.sent.length = 0;
    mock.drop();
    await waitFor(() => mock.connectCount() === 2 && mock.sent.length >= 3);

    expect(mock.sent).toEqual([
      expect.objectContaining({ type: "session.update" }),
      message("user", "input_text", "Q1"),
      message("assistant", "text", "A1"),
    ]);
    expect(events.some((event) => event.type === "error" && event.cause.message.includes("history was lost"))).toBe(false);
    await adapter.close();
  });

  it("BUG2: re-sends session.update (config + tools) on reconnect and surfaces history loss", async () => {
    const { adapter, events, mock } = await open({ tools: [CONSULT_TOOL] });
    expect(mock.sentTypes()).toEqual(["session.update"]);
    expect(mock.connectCount()).toBe(1);

    mock.drop();
    await waitFor(() => mock.sent.length >= 2);
    expect(mock.connectCount()).toBeGreaterThanOrEqual(2);
    expect(mock.sent[1]).toEqual(mock.sent[0]);
    expect(mock.sent[1]).toMatchObject({ session: { tools: [{ name: "consult_knowledge" }] } });

    await waitFor(() => events.some((e) => e.type === "error" && e.recoverable && /history/i.test(e.cause.message)));
    await adapter.close();
  });

  it("normalizes provider server events into RealtimeEvent", async () => {
    const { events, mock } = await open();
    const pcm16 = new Uint8Array([9, 10, 11, 12]);
    const query = { query: "late add biology" };
    mock.inject(
      { type: "response.created" },
      { type: "response.output_audio.delta", delta: bytesToBase64(pcm16) },
      { type: "input_audio_buffer.speech_started" },
      { type: "response.output_audio_transcript.delta", delta: "Let me " },
      { type: "response.output_audio_transcript.done", transcript: "Let me check that." },
      {
        type: "response.done",
        response: {
          output: [
            { type: "function_call", call_id: "call_123", name: "consult_knowledge", arguments: JSON.stringify(query) },
          ],
        },
      },
      { type: "error", error: { message: "rate limited", code: "rate_limit_exceeded" } },
    );

    await waitFor(() => events.length >= 8);
    expect(events).toEqual([
      { type: "response_started" },
      { type: "audio", pcm16, sampleRateHz: 24000 },
      { type: "speech_started" },
      { type: "transcript", role: "assistant", text: "Let me ", final: false },
      { type: "transcript", role: "assistant", text: "Let me check that.", final: true },
      { type: "tool_call", toolId: "call_123", toolName: "consult_knowledge", args: query },
      { type: "response_done" },
      { type: "error", cause: new Error("rate limited"), recoverable: true },
    ]);
  });

  it("swallows the benign response-cancel race error so multi-turn sessions survive", async () => {
    const { events, mock } = await open();
    mock.inject(
      {
        type: "error",
        error: { message: "Cancellation failed: no active response found", code: "response_cancel_not_active" },
      },
      { type: "error", error: { message: "Cancellation failed: no active response found." } },
      { type: "response.created" },
      { type: "response.done" },
    );
    await waitFor(() => events.length >= 2);
    expect(events).toEqual([{ type: "response_started" }, { type: "response_done" }]);
  });

  it("exposes gpt-realtime-2 capability flags", async () => {
    const { adapter } = await open();
    expect(adapter.caps).toEqual({
      inputSampleRateHz: 24000,
      outputSampleRateHz: 24000,
      supportsConcurrentToolAudio: true,
      supportsTruncate: true,
      emitsServerSpeechStarted: true,
      supportsTextOnlyModality: false,
    });
  });

  it("R-04: base64 encode/decode works without Buffer or process", async () => {
    const saved = { Buffer: globalThis.Buffer, process: globalThis.process };
    Reflect.deleteProperty(globalThis, "Buffer");
    Reflect.deleteProperty(globalThis, "process");
    try {
      const pcm = new Uint8Array([0, 1, 2, 3, 255, 128]);
      const encoded = bytesToBase64(pcm);
      expect(base64ToBytes(encoded)).toEqual(pcm);

      const { adapter, mock } = await open();
      adapter.sendAudio(pcm);
      expect(mock.sent[1]!["audio"]).toBe(encoded);
    } finally {
      Object.assign(globalThis, saved);
    }
  });

  it("R-06: forwards optional session config into session.update", async () => {
    const { adapter, mock } = await open({
      instructions: "You are a helpful assistant.",
      modalities: ["audio", "text"],
      temperature: 0.7,
      inputTranscription: { model: "whisper-1" },
      toolChoice: "required",
      inputRateHz: 16000,
      outputRateHz: 16000,
    });

    expect(mock.sent[0]).toEqual({
      type: "session.update",
      session: {
        type: "realtime",
        model: "gpt-realtime-2",
        output_modalities: ["audio", "text"],
        instructions: "You are a helpful assistant.",
        temperature: 0.7,
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 16000 },
            turn_detection: { type: "semantic_vad" },
            transcription: { model: "whisper-1" },
          },
          output: { format: { type: "audio/pcm", rate: 16000 }, voice: "marin" },
        },
        tools: [],
        tool_choice: "required",
      },
    });
    expect(adapter.caps.inputSampleRateHz).toBe(16000);
    expect(adapter.caps.outputSampleRateHz).toBe(16000);
  });

  it("cfg-flex: audio formats, noise_reduction, max_output_tokens, and sessionConfig reach session.update", async () => {
    const pcmu = { type: "audio/pcmu", rate: 8000 };
    const { mock } = await open({
      inputAudioFormat: pcmu,
      outputAudioFormat: pcmu,
      noiseReduction: { type: "near_field" },
      maxOutputTokens: 2048,
      sessionConfig: { speed: 1.1, tracing: { workflow_name: "cfg-flex" } },
    });

    expect(mock.sent[0]!["session"]).toEqual({
      type: "realtime",
      model: "gpt-realtime-2",
      output_modalities: ["audio"],
      audio: {
        input: { format: pcmu, turn_detection: { type: "semantic_vad" }, noise_reduction: { type: "near_field" } },
        output: { format: pcmu, voice: "marin" },
      },
      tools: [],
      tool_choice: "auto",
      max_output_tokens: 2048,
      speed: 1.1,
      tracing: { workflow_name: "cfg-flex" },
    });
  });
});
