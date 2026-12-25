import { describe, expect, it } from "vitest";

import { OPENAI_URL, openOverMockSocket, trackedAbortSignal, waitFor } from "./__tests__/test-helpers.js";
import { createOpenAiCompatibleRealtimeAdapter, type OpenAiCompatibleRealtimeConfig } from "./openai-compatible-realtime.js";
import type { RealtimeEvent } from "./realtime-adapter.js";

const SESSION = { type: "realtime", model: "gpt-realtime-2", output_modalities: ["text"] };

const open = (extra: Partial<OpenAiCompatibleRealtimeConfig> = {}, signal?: AbortSignal) =>
  openOverMockSocket((socketFactory) =>
    createOpenAiCompatibleRealtimeAdapter({
      apiKey: "test-key",
      socketFactory,
      defaultModel: "gpt-realtime-2",
      url: () => OPENAI_URL,
      caps: {
        inputSampleRateHz: 24_000,
        outputSampleRateHz: 24_000,
        supportsConcurrentToolAudio: true,
        supportsTruncate: true,
        emitsServerSpeechStarted: true,
        supportsTextOnlyModality: true,
      },
      buildSessionUpdate: () => SESSION,
      supportsTruncate: true,
      defaultErrorMessage: "OpenAI Realtime error",
      ...extra,
    }),
    signal,
  );

const said = (text: string, final: boolean): RealtimeEvent => ({ type: "transcript", role: "assistant", text, final });

describe("createOpenAiCompatibleRealtimeAdapter", () => {
  it("lets go of a long-lived abort signal when it closes", async () => {
    const parent = trackedAbortSignal();
    const { adapter } = await open({}, parent.signal);
    expect(parent.listenerCount()).toBe(1);
    await adapter.close();
    expect(parent.listenerCount()).toBe(0);
  });

  it.each<[string, Array<Record<string, unknown>>, RealtimeEvent[]]>([
    [
      "response.output_text.delta as assistant transcript (final=false)",
      [{ type: "response.created" }, { type: "response.output_text.delta", delta: "Let me " }],
      [{ type: "response_started" }, said("Let me ", false)],
    ],
    [
      "response.output_text.done as final assistant transcript with accumulated text",
      [
        { type: "response.created" },
        { type: "response.output_text.delta", delta: "Let me " },
        { type: "response.output_text.done", text: "Let me check that." },
      ],
      [{ type: "response_started" }, said("Let me ", false), said("Let me check that.", true)],
    ],
    [
      "the accumulated deltas when response.output_text.done omits text",
      [
        { type: "response.created" },
        { type: "response.output_text.delta", delta: "Hello" },
        { type: "response.output_text.done" },
      ],
      [{ type: "response_started" }, said("Hello", false), said("Hello", true)],
    ],
    [
      "response.usage token counts on response_done so the native front can be metered",
      [
        {
          type: "response.done",
          response: { output: [], usage: { input_tokens: 320, output_tokens: 45, total_tokens: 365 } },
        },
      ],
      [{ type: "response_done", usage: { inputTokens: 320, outputTokens: 45, totalTokens: 365 } }],
    ],
    [
      "a plain response_done when the provider reports no usage",
      [{ type: "response.done", response: { output: [] } }],
      [{ type: "response_done" }],
    ],
    [
      "input_audio_buffer.speech_stopped",
      [{ type: "input_audio_buffer.speech_stopped" }],
      [{ type: "speech_stopped" }],
    ],
  ])("surfaces %s", async (_name, messages, expected) => {
    const { events, mock } = await open();
    mock.inject(...messages);
    await waitFor(() => events.length >= expected.length);
    expect(events).toStrictEqual(expected);
  });

  it("merges sessionExtra into session.update after buildSessionUpdate", async () => {
    const sessionExtra = { tracing: { workflow_name: "extra" }, temperature: 0.2 };
    const { mock } = await open({ sessionExtra });
    expect(mock.sent[0]).toEqual({ type: "session.update", session: { ...SESSION, ...sessionExtra } });
  });

  it("requestResponse sends input_audio_buffer.commit then response.create (Syrinx-owned turns)", async () => {
    const { adapter, mock } = await open();
    adapter.requestResponse!();
    expect(mock.sent.slice(1)).toEqual([{ type: "input_audio_buffer.commit" }, { type: "response.create" }]);
  });
});
