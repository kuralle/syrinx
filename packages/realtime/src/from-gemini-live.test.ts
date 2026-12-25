import { afterEach, describe, expect, it, vi } from "vitest";

import type { LiveServerMessage } from "@google/genai";

import { CONSULT_TOOL, recordEvents, sleep, trackedAbortSignal } from "./__tests__/test-helpers.js";
import { bytesToBase64 } from "./base64.js";
import { fromGeminiLive, type GeminiLiveOptions } from "./from-gemini-live.js";
import type { RealtimeAdapter, RealtimeEvent } from "./realtime-adapter.js";

interface LiveConnectArgs {
  model: string;
  config: Record<string, unknown>;
  callbacks: {
    onopen?: () => void;
    onmessage?: (msg: LiveServerMessage) => void;
    onclose?: (ev: { reason?: string }) => void;
  };
}

const sendRealtimeInput = vi.fn();
const sendToolResponse = vi.fn();
const sendClientContent = vi.fn();
const closeSession = vi.fn();
const GoogleGenAI = vi.fn();
let live: LiveConnectArgs["callbacks"] = {};

const liveConnect = vi.fn().mockImplementation(async ({ callbacks }: LiveConnectArgs) => {
  live = callbacks;
  queueMicrotask(() => callbacks.onopen?.());
  return { sendRealtimeInput, sendToolResponse, sendClientContent, close: closeSession };
});

vi.mock("@google/genai", () => ({
  GoogleGenAI: GoogleGenAI.mockImplementation(() => ({ live: { connect: liveConnect } })),
  Modality: { AUDIO: "AUDIO" },
  Behavior: { UNSPECIFIED: "UNSPECIFIED", BLOCKING: "BLOCKING", NON_BLOCKING: "NON_BLOCKING" },
  FunctionResponseScheduling: {
    SCHEDULING_UNSPECIFIED: "SCHEDULING_UNSPECIFIED",
    SILENT: "SILENT",
    WHEN_IDLE: "WHEN_IDLE",
    INTERRUPT: "INTERRUPT",
  },
}));

type EventOf<T extends RealtimeEvent["type"]> = Extract<RealtimeEvent, { type: T }>;
type GeminiAdapter = ReturnType<typeof fromGeminiLive>;
type ToolResponseOptions = NonNullable<Parameters<RealtimeAdapter["injectToolResult"]>[2]>;

const opened: RealtimeAdapter[] = [];

async function openGemini(opts: Partial<GeminiLiveOptions> = {}) {
  const adapter = fromGeminiLive({ apiKey: "test-key", ...opts });
  opened.push(adapter);
  const recording = recordEvents(adapter.events);
  await adapter.open(new AbortController().signal);
  return {
    adapter,
    recording,
    of: <T extends RealtimeEvent["type"]>(type: T) =>
      recording.events.filter((event): event is EventOf<T> => event.type === type),
  };
}

const openWithTool = () => openGemini({ tools: [CONSULT_TOOL] });

afterEach(async () => {
  for (const adapter of opened.splice(0)) await adapter.close();
  vi.useRealTimers();
  vi.clearAllMocks();
  live = {};
});

function connectArgs(call = 0): LiveConnectArgs {
  return liveConnect.mock.calls[call]![0] as LiveConnectArgs;
}

function inject(msg: Partial<LiveServerMessage> & Record<string, unknown>): void {
  if (!live.onmessage) throw new Error("mock session onmessage not wired");
  live.onmessage(msg as LiveServerMessage);
}

const injectToolCall = (id: string): void =>
  inject({ toolCall: { functionCalls: [{ id, name: "consult_knowledge", args: { query: "test" } }] } });

const injectAudio = (pcm16: Uint8Array): void =>
  inject({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { data: bytesToBase64(pcm16), mimeType: "audio/pcm;rate=24000" } }] },
    },
  });

const cancelToolCall = (id: string): void => inject({ toolCallCancellation: { ids: [id] } });
const completeTurn = (): void => inject({ serverContent: { turnComplete: true } });

const toolFrames = (): unknown[] => sendToolResponse.mock.calls.map(([frame]) => frame);

const toolFrame = (id: string, result: string, extra: ToolResponseOptions = {}) => ({
  functionResponses: [{ id, name: "consult_knowledge", ...extra, response: { result } }],
});

const unknownTool = (id: string): RealtimeEvent => ({
  type: "error",
  cause: new Error(`unknown tool id "${id}" for Gemini tool response`),
  recoverable: false,
});

const REESTABLISHED: RealtimeEvent = {
  type: "error",
  cause: new Error("Gemini Live session reestablished ahead of goAway"),
  recoverable: true,
};

const expectConnects = (times: number) => vi.waitFor(() => expect(liveConnect).toHaveBeenCalledTimes(times));
const expectReestablished = (events: readonly RealtimeEvent[]) =>
  vi.waitFor(() => expect(events).toContainEqual(REESTABLISHED));

it("lets go of a long-lived abort signal when it closes", async () => {
  const parent = trackedAbortSignal();
  const adapter = fromGeminiLive({ apiKey: "test-key" });
  opened.push(adapter);
  await adapter.open(parent.signal);
  expect(parent.listenerCount()).toBe(1);
  await adapter.close();
  expect(parent.listenerCount()).toBe(0);
});

describe("fromGeminiLive", () => {
  it.each([
    [
      "frames silent context as a user-role update because Gemini drops system history",
      (adapter: RealtimeAdapter) => adapter.injectContext!("Use the verified deadline."),
      "[Context-only instruction]\nUse the verified deadline.",
      false,
    ],
    [
      "sends a typed user turn via sendClientContent with turnComplete",
      (adapter: RealtimeAdapter) => adapter.sendText!("when is the late-add deadline?"),
      "when is the late-add deadline?",
      true,
    ],
  ])("%s", async (_name, send, text, turnComplete) => {
    const { adapter } = await openGemini();
    send(adapter);
    expect(sendClientContent).toHaveBeenCalledWith({ turns: [{ role: "user", parts: [{ text }] }], turnComplete });
  });

  it("emits a nonrecoverable error when the socket closes with a reason (e.g. invalid API key)", async () => {
    const reason = "API key not valid. Please pass a valid API key.";
    const { of } = await openGemini({ apiKey: "bad-key" });
    live.onclose?.({ reason });
    await vi.waitFor(() => expect(of("error")).toEqual([{ type: "error", cause: new Error(reason), recoverable: false }]));
  });

  it("emits client calls for open, audio, and tool result (echoing the provider-issued tool id)", async () => {
    const { adapter } = await openWithTool();
    expect(liveConnect).toHaveBeenCalledTimes(1);
    expect(connectArgs().model).toBe("gemini-3.1-flash-live-preview");
    expect(connectArgs().config["inputAudioTranscription"]).toEqual({});
    expect(connectArgs().config["outputAudioTranscription"]).toEqual({});

    const pcm = new Uint8Array([0, 1, 2, 3]);
    adapter.sendAudio(pcm);
    injectToolCall("call_abc");
    adapter.injectToolResult("call_abc", "Late Add Petition required.");
    adapter.cancelResponse(420);

    expect(toolFrames()).toStrictEqual([toolFrame("call_abc", "Late Add Petition required.")]);
    expect(sendRealtimeInput.mock.calls).toEqual([
      [{ audio: { data: bytesToBase64(pcm), mimeType: "audio/pcm;rate=16000" } }],
    ]);
  });

  it("builds the documented transcription, speech, and API-version setup options", async () => {
    await openGemini({
      transcription: { input: true, output: { languageCodes: ["en-US"] } },
      speechConfig: { voice: "Kore", languageCode: "en-US" },
      apiVersion: "v1alpha",
    });
    expect(GoogleGenAI).toHaveBeenCalledWith({ apiKey: "test-key", httpOptions: { apiVersion: "v1alpha" } });
    expect(connectArgs().config).toEqual({
      responseModalities: ["AUDIO"],
      sessionResumption: {},
      inputAudioTranscription: {},
      outputAudioTranscription: { languageCodes: ["en-US"] },
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } }, languageCode: "en-US" },
    });
  });

  const activityOnly = { turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY" };
  const highSensitivity = { startOfSpeechSensitivity: "START_SENSITIVITY_HIGH" };
  const { parameters: parametersJsonSchema, ...toolIdentity } = CONSULT_TOOL;
  const declared = (extra: Record<string, unknown> = {}) => [
    { functionDeclarations: [{ ...toolIdentity, parametersJsonSchema, ...extra }] },
  ];

  it.each<[string, Partial<GeminiLiveOptions>, string, unknown]>([
    ["enables handle issuance even without a prior handle (G4/WBS-4)", {}, "sessionResumption", {}],
    ["a tool with no behavior has no behavior key anywhere", { tools: [CONSULT_TOOL] }, "tools", declared()],
    [
      "a NON_BLOCKING tool declares Behavior.NON_BLOCKING",
      { tools: [{ ...CONSULT_TOOL, behavior: "NON_BLOCKING" }] },
      "tools",
      declared({ behavior: "NON_BLOCKING" }),
    ],
    [
      "an explicitly BLOCKING tool declares Behavior.BLOCKING",
      { tools: [{ ...CONSULT_TOOL, behavior: "BLOCKING" }] },
      "tools",
      declared({ behavior: "BLOCKING" }),
    ],
    [
      "manualActivityDetection false passes a caller-supplied realtimeInputConfig through verbatim",
      { manualActivityDetection: false, realtimeInputConfig: activityOnly },
      "realtimeInputConfig",
      activityOnly,
    ],
    [
      "manualActivityDetection true disables Gemini's server VAD",
      { manualActivityDetection: true },
      "realtimeInputConfig",
      { automaticActivityDetection: { disabled: true } },
    ],
    [
      "manualActivityDetection merges into realtimeInputConfig, including a nested automaticActivityDetection",
      {
        manualActivityDetection: true,
        realtimeInputConfig: { ...activityOnly, automaticActivityDetection: highSensitivity },
      },
      "realtimeInputConfig",
      { ...activityOnly, automaticActivityDetection: { ...highSensitivity, disabled: true } },
    ],
  ])("connect config: %s", async (_name, opts, key, expected) => {
    await openGemini(opts);
    expect(connectArgs().config[key]).toStrictEqual(expected);
  });

  it.each<[string, Partial<GeminiLiveOptions>, string]>([
    ["input transcription is disabled", { transcription: { input: false, output: false } }, "inputAudioTranscription"],
    ["output transcription is disabled", { transcription: { input: false, output: false } }, "outputAudioTranscription"],
    ["sessionResumption is false", { sessionResumption: false }, "sessionResumption"],
    ["manualActivityDetection is unset", {}, "realtimeInputConfig"],
  ])("connect config: when %s the field is omitted entirely", async (_name, opts, key) => {
    await openGemini(opts);
    expect(connectArgs().config).not.toHaveProperty(key);
  });

  it("cfg-flex: every passthrough option, sessionResumption, and connectConfig reach live.connect", async () => {
    const passthrough = {
      responseModalities: ["AUDIO", "TEXT"],
      temperature: 0.4,
      topP: 0.9,
      topK: 32,
      maxOutputTokens: 1024,
      mediaResolution: "MEDIA_RESOLUTION_MEDIUM",
      seed: 7,
      generationConfig: { candidateCount: 1 },
      safetySettings: [{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" }],
      thinkingConfig: { includeThoughts: false },
      enableAffectiveDialog: true,
      realtimeInputConfig: activityOnly,
      contextWindowCompression: { slidingWindow: {} },
      proactivity: { proactiveAudio: true },
      explicitVadSignal: true,
    };
    await openGemini({
      ...passthrough,
      sessionResumption: { transparent: true },
      sessionResumptionHandle: "handle-prev",
      connectConfig: { avatarConfig: { enabled: false } },
    });
    expect(connectArgs().config).toEqual({
      ...passthrough,
      sessionResumption: { transparent: true, handle: "handle-prev" },
      avatarConfig: { enabled: false },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    });
  });

  it("G4/WBS-4: native resume passes a prior handle through and surfaces only new resumable handles", async () => {
    const { recording } = await openGemini({ sessionResumptionHandle: "handle-prev" });
    expect(connectArgs().config["sessionResumption"]).toEqual({ handle: "handle-prev" });
    expect(sendClientContent).not.toHaveBeenCalled();

    inject({ sessionResumptionUpdate: { newHandle: "handle-next", resumable: true } });
    inject({ sessionResumptionUpdate: { newHandle: "", resumable: false } });
    await sleep(0);
    expect(recording.events).toEqual([{ type: "resumption_handle", handle: "handle-next" }]);
  });

  it("normalizes provider server messages into RealtimeEvent", async () => {
    const { recording } = await openGemini();
    const pcm16 = new Uint8Array([9, 10, 11, 12]);
    inject({ setupComplete: {} });
    injectAudio(pcm16);
    inject({ serverContent: { interrupted: true } });
    inject({ serverContent: { inputTranscription: { text: "Can I add Biology?", finished: true } } });
    inject({ serverContent: { outputTranscription: { text: "Let me check that.", finished: true } } });
    injectToolCall("call_123");
    completeTurn();
    await sleep(0);

    expect(recording.events).toEqual([
      { type: "response_started" },
      { type: "audio", pcm16, sampleRateHz: 24000 },
      { type: "speech_started" },
      { type: "transcript", role: "user", text: "Can I add Biology?", final: true },
      { type: "transcript", role: "assistant", text: "Let me check that.", final: true },
      { type: "tool_call", toolId: "call_123", toolName: "consult_knowledge", args: { query: "test" } },
      { type: "response_done" },
    ]);
  });

  it.each([undefined, "gemini-2.5-flash-native-audio-latest"])("exposes Gemini Live capability flags (model %s)", (model) => {
    expect(fromGeminiLive({ apiKey: "test-key", model }).caps).toEqual({
      inputSampleRateHz: 16_000,
      outputSampleRateHz: 24_000,
      supportsNativeResume: true,
      supportsConcurrentToolAudio: false,
      supportsTruncate: false,
      emitsServerSpeechStarted: true,
      supportsToolBehavior: true,
    });
  });

  it("omits id from functionResponses when Gemini omits one on the tool call", async () => {
    const localToolId = "00000000-0000-4000-8000-000000000001";
    const uuidSpy = vi.spyOn(crypto, "randomUUID").mockReturnValue(localToolId);
    const { adapter } = await openWithTool();

    inject({ toolCall: { functionCalls: [{ name: "consult_knowledge", args: { query: "deadline" } }] } });
    adapter.injectToolResult(localToolId, "March 15.");
    expect(toolFrames()).toStrictEqual([
      { functionResponses: [{ name: "consult_knowledge", response: { result: "March 15." } }] },
    ]);
    uuidSpy.mockRestore();
  });

  describe("tool id lifetime", () => {
    it("a terminal response drops the entry — a second response for the same id then errors", async () => {
      const { adapter, of } = await openWithTool();
      const ids = ["call_a", "call_b", "call_c"];
      for (const id of ids) {
        injectToolCall(id);
        adapter.injectToolResult(id, "ok");
        adapter.injectToolResult(id, "again");
      }
      await sleep(0);
      expect(toolFrames()).toStrictEqual(ids.map((id) => toolFrame(id, "ok")));
      expect(of("error")).toEqual(ids.map(unknownTool));
    });

    it("willContinue: true keeps the entry resolvable — a generator sequence sends several responses for one id", async () => {
      const { adapter, of } = await openWithTool();
      injectToolCall("call_generator");
      adapter.injectToolResult("call_generator", "still looking", { willContinue: true });
      adapter.injectToolResult("call_generator", "final answer");
      adapter.injectToolResult("call_generator", "too late");
      await sleep(0);
      expect(toolFrames()).toStrictEqual([
        toolFrame("call_generator", "still looking", { willContinue: true }),
        toolFrame("call_generator", "final answer"),
      ]);
      expect(of("error")).toEqual([unknownTool("call_generator")]);
    });

    it("a generator sequence spanning a turnComplete still resolves its later responses", async () => {
      const { adapter } = await openWithTool();
      injectToolCall("call_cross_turn");
      adapter.injectToolResult("call_cross_turn", "still looking", { willContinue: true });
      completeTurn();
      adapter.injectToolResult("call_cross_turn", "final answer, after turnComplete");
      expect(toolFrames()[1]).toStrictEqual(toolFrame("call_cross_turn", "final answer, after turnComplete"));
    });

    it("willContinue: false plus scheduling: SILENT finishes the call — both fields at the top level", async () => {
      const { adapter, of } = await openWithTool();
      injectToolCall("call_silent_finish");
      adapter.injectToolResult("call_silent_finish", "", { willContinue: false, scheduling: "SILENT" });
      adapter.injectToolResult("call_silent_finish", "too late");
      await sleep(0);
      expect(toolFrames()).toStrictEqual([
        toolFrame("call_silent_finish", "", { willContinue: false, scheduling: "SILENT" }),
      ]);
      expect(of("error")).toEqual([unknownTool("call_silent_finish")]);
    });

    it("evicts only the oldest orphaned entry at cap and keeps newer ids resolvable", async () => {
      const { adapter, of } = await openWithTool();
      for (let i = 0; i <= 256; i++) injectToolCall(`orphan_${i}`);
      adapter.injectToolResult("orphan_0", "too late");
      adapter.injectToolResult("orphan_1", "still valid");
      adapter.injectToolResult("orphan_255", "in flight");
      adapter.injectToolResult("orphan_256", "newest survives");
      await sleep(0);
      expect(of("error")).toEqual([unknownTool("orphan_0")]);
      expect(toolFrames()).toStrictEqual([
        toolFrame("orphan_1", "still valid"),
        toolFrame("orphan_255", "in flight"),
        toolFrame("orphan_256", "newest survives"),
      ]);
    });

    it("clears outstanding entries on close", async () => {
      const { adapter } = await openWithTool();
      injectToolCall("orphan_close");
      await adapter.close();
      expect(() => adapter.injectToolResult("orphan_close", "late")).not.toThrow();
    });
  });

  describe("toolCallCancellation", () => {
    it.each([
      ["a default tool", undefined, undefined],
      ["an outstanding NON_BLOCKING call (barge-in)", "NON_BLOCKING", { scheduling: "INTERRUPT" }],
    ] as const)("cancels %s so a later injectToolResult is a silent no-op", async (_name, behavior, lateOpts) => {
      const { adapter, of } = await openGemini({ tools: [{ ...CONSULT_TOOL, behavior }] });
      injectToolCall("call_cancel_me");
      cancelToolCall("call_cancel_me");
      adapter.injectToolResult("call_cancel_me", "too late — the server already discarded this call", lateOpts);
      injectToolCall("call_after_cancel");
      adapter.injectToolResult("call_after_cancel", "still works");
      await sleep(0);

      expect(of("tool_call_cancelled")).toEqual([{ type: "tool_call_cancelled", toolIds: ["call_cancel_me"] }]);
      expect(toolFrames()).toStrictEqual([toolFrame("call_after_cancel", "still works")]);
      expect(of("error")).toEqual([]);
    });

    it("ignores a cancellation naming an unknown or already-answered id, silently", async () => {
      const { adapter, of } = await openWithTool();
      cancelToolCall("ghost_id_never_issued");
      injectToolCall("call_already_done");
      adapter.injectToolResult("call_already_done", "resolved");
      cancelToolCall("call_already_done");
      injectToolCall("call_canary");
      adapter.injectToolResult("call_canary", "fine");
      await sleep(0);

      expect(toolFrames()).toStrictEqual([toolFrame("call_already_done", "resolved"), toolFrame("call_canary", "fine")]);
      expect(of("error")).toEqual([]);
      expect(of("tool_call_cancelled")).toEqual([
        { type: "tool_call_cancelled", toolIds: ["ghost_id_never_issued"] },
        { type: "tool_call_cancelled", toolIds: ["call_already_done"] },
      ]);
    });

    it("never matches a synthesised (non-provider) tool id", async () => {
      const synthesizedId = "00000000-0000-4000-8000-000000000099";
      const uuidSpy = vi.spyOn(crypto, "randomUUID").mockReturnValue(synthesizedId);
      const { adapter } = await openWithTool();
      inject({
        toolCall: {
          functionCalls: [
            { id: "call_provider_issued", name: "consult_knowledge", args: { query: "a" } },
            { name: "consult_knowledge", args: { query: "b" } },
          ],
        },
      });
      cancelToolCall("call_provider_issued");
      adapter.injectToolResult("call_provider_issued", "too late");
      expect(sendToolResponse).not.toHaveBeenCalled();

      adapter.injectToolResult(synthesizedId, "still valid");
      expect(toolFrames()).toStrictEqual([
        { functionResponses: [{ name: "consult_knowledge", response: { result: "still valid" } }] },
      ]);
      uuidSpy.mockRestore();
    });

    it("bounds cancelled ids at the same cap, so an id whose delegate never answers can't leak forever", async () => {
      const { adapter, of } = await openWithTool();
      for (let i = 0; i < 257; i++) cancelToolCall(`orphan_${i}`);
      adapter.injectToolResult("orphan_0", "too late — evicted");
      adapter.injectToolResult("orphan_256", "too late — still tracked");
      injectToolCall("call_after_cap_canary");
      adapter.injectToolResult("call_after_cap_canary", "fine");
      await sleep(0);
      expect(of("error")).toEqual([unknownTool("orphan_0")]);
      expect(toolFrames()).toStrictEqual([toolFrame("call_after_cap_canary", "fine")]);
    });
  });

  it.each<[string, ToolResponseOptions | undefined]>([
    ["INTERRUPT at functionResponses[0].scheduling, not nested inside response", { scheduling: "INTERRUPT" }],
    ["SILENT as its own enum member", { scheduling: "SILENT" }],
    ["WHEN_IDLE as its own enum member", { scheduling: "WHEN_IDLE" }],
    ["no scheduling key anywhere when none was given", undefined],
  ])("a NON_BLOCKING tool result carries %s", async (_name, opts) => {
    const { adapter } = await openGemini({ tools: [{ ...CONSULT_TOOL, behavior: "NON_BLOCKING" }] });
    injectToolCall("call_sched");
    adapter.injectToolResult("call_sched", "answer", opts);
    expect(toolFrames()).toStrictEqual([toolFrame("call_sched", "answer", opts)]);
  });

  describe("usageMetadata", () => {
    const usage = (promptTokenCount: number, responseTokenCount: number, totalTokenCount: number) =>
      inject({ usageMetadata: { promptTokenCount, responseTokenCount, totalTokenCount } });

    it("maps only the fields a partial usageMetadata carries, leaving the rest absent", async () => {
      const { recording } = await openGemini();
      inject({ usageMetadata: { promptTokenCount: 30 } });
      completeTurn();
      await sleep(0);
      expect(recording.events).toStrictEqual([{ type: "response_done", usage: { inputTokens: 30 } }]);
    });

    it("attaches mapped usage to response_done and does not carry it over to a turn that reports none", async () => {
      const { recording } = await openGemini();
      usage(120, 45, 165);
      completeTurn();
      completeTurn();
      await sleep(0);
      expect(recording.events).toStrictEqual([
        { type: "response_done", usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } },
        { type: "response_done" },
      ]);
    });

    it("produces a bare response_done when no usageMetadata ever arrived", async () => {
      const { recording } = await openGemini();
      completeTurn();
      await sleep(0);
      expect(recording.events).toStrictEqual([{ type: "response_done" }]);
    });

    it("does not carry usage across a goAway session swap", async () => {
      const { recording, of } = await openGemini();
      inject({ setupComplete: {} });
      usage(999, 999, 1998);
      inject({ goAway: {} });
      await expectReestablished(recording.events);
      expect(liveConnect).toHaveBeenCalledTimes(2);
      completeTurn();
      await sleep(0);
      expect(of("response_done")).toStrictEqual([{ type: "response_done" }]);
    });
  });

  describe("goAway reconnect", () => {
    const goAwayIn50s = (): void => inject({ goAway: { timeLeft: "50s" } });

    it("reconnects with the latest resumption handle when idle, and it is observable", async () => {
      const { recording } = await openGemini();
      inject({ sessionResumptionUpdate: { newHandle: "handle-latest", resumable: true } });
      goAwayIn50s();
      await expectReestablished(recording.events);
      expect(liveConnect).toHaveBeenCalledTimes(2);
      expect(connectArgs(1).config["sessionResumption"]).toEqual({ handle: "handle-latest" });
    });

    it("does NOT reconnect while a response is in flight, and swaps once it completes", async () => {
      await openGemini();
      inject({ setupComplete: {} });
      goAwayIn50s();
      await sleep(0);
      expect(liveConnect).toHaveBeenCalledTimes(1);
      completeTurn();
      await expectConnects(2);
    });

    it("forces the swap at the hard cutoff even if the response never completes", async () => {
      vi.useFakeTimers();
      const { adapter } = await openGemini();
      inject({ setupComplete: {} });
      inject({ goAway: { timeLeft: "10s" } });
      expect(liveConnect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(liveConnect).toHaveBeenCalledTimes(2);
      await adapter.close();
    });

    it("a failed reconnect leaves the live session working and retries at the next boundary", async () => {
      const { of } = await openGemini();
      expect(liveConnect).toHaveBeenCalledTimes(1);
      liveConnect.mockRejectedValueOnce(new Error("connect failed"));
      goAwayIn50s();
      await vi.waitFor(() =>
        expect(of("error")).toEqual([{ type: "error", cause: new Error("connect failed"), recoverable: true }]),
      );
      expect(liveConnect).toHaveBeenCalledTimes(2);

      completeTurn();
      await vi.waitFor(() => expect(of("response_done")).toHaveLength(1));
      await expectConnects(3);
    });

    it.each([
      ["a missing", {}],
      ["an unparseable", { timeLeft: "not-a-duration" }],
    ])("goAway with %s timeLeft still reconnects immediately", async (_name, goAway) => {
      await openGemini();
      inject({ goAway });
      await expectConnects(2);
    });

    it("keeps adapter.events open across the swap: audio flows before and after", async () => {
      const { adapter, recording, of } = await openGemini();
      const before = new Uint8Array([1, 2, 3, 4]);
      const after = new Uint8Array([9, 8, 7, 6]);
      injectAudio(before);
      await vi.waitFor(() => expect(of("audio")).toHaveLength(1));
      completeTurn();
      goAwayIn50s();
      await expectConnects(2);
      injectAudio(after);
      await vi.waitFor(() => expect(of("audio")).toHaveLength(2));
      expect(of("audio").map((event) => event.pcm16)).toEqual([before, after]);

      expect(recording.ended).toBe(false);
      await adapter.close();
      await recording.end;
      expect(recording.ended).toBe(true);
    });

    it("the rebuilt connect config matches the original field-by-field, except sessionResumption.handle", async () => {
      await openGemini({
        temperature: 0.4,
        topP: 0.9,
        tools: [CONSULT_TOOL],
        sessionResumption: { transparent: true },
      });
      inject({ sessionResumptionUpdate: { newHandle: "handle-fresh", resumable: true } });
      goAwayIn50s();
      await expectConnects(2);

      expect(connectArgs(0).config["sessionResumption"]).toEqual({ transparent: true });
      expect(connectArgs(1).config).toEqual({
        ...connectArgs(0).config,
        sessionResumption: { transparent: true, handle: "handle-fresh" },
      });
    });

    it("the manualActivityDetection merge is rebuilt from opts on reconnect", async () => {
      const { recording } = await openGemini({ manualActivityDetection: true, realtimeInputConfig: activityOnly });
      goAwayIn50s();
      await expectReestablished(recording.events);
      expect(connectArgs(1).config["realtimeInputConfig"]).toEqual({
        ...activityOnly,
        automaticActivityDetection: { disabled: true },
      });
    });

    it("releases a tool call outstanding across the swap instead of carrying it", async () => {
      const { adapter, recording, of } = await openWithTool();
      injectToolCall("call_across_swap");
      goAwayIn50s();
      await expectReestablished(recording.events);
      adapter.injectToolResult("call_across_swap", "too late");
      await sleep(0);
      expect(of("error")).toEqual([REESTABLISHED, unknownTool("call_across_swap")]);
      expect(sendToolResponse).not.toHaveBeenCalled();
    });

    it("close() after a reconnect closes the current session and does not throw on the retired one", async () => {
      const { adapter, recording } = await openGemini();
      goAwayIn50s();
      await expectReestablished(recording.events);
      closeSession.mockClear();
      await expect(adapter.close()).resolves.toBeUndefined();
      expect(closeSession).toHaveBeenCalledTimes(1);
    });

    it("close() during the swap also closes the replacement session and never reports it reestablished", async () => {
      const { adapter, recording } = await openGemini();
      inject({ goAway: {} });
      await adapter.close();
      await sleep(0);
      expect(liveConnect).toHaveBeenCalledTimes(2);
      expect(closeSession).toHaveBeenCalledTimes(2);
      expect(recording.events).toEqual([]);
    });

    it("ignores a stale callback fired late by the retired session after the swap", async () => {
      const { adapter, recording, of } = await openGemini();
      goAwayIn50s();
      await expectReestablished(recording.events);

      connectArgs(0).callbacks.onclose?.({ reason: "" });
      await sleep(0);
      expect(recording.ended).toBe(false);
      injectAudio(new Uint8Array([5, 5, 5, 5]));
      await vi.waitFor(() => expect(of("audio")).toHaveLength(1));

      await adapter.close();
      await recording.end;
      expect(recording.ended).toBe(true);
    });
  });

  describe("requestResponse and manual activity signals", () => {
    it.each([
      ["requestResponse()", (a: GeminiAdapter) => a.requestResponse!(), { activityEnd: {} }],
      ["startUserActivity()", (a: GeminiAdapter) => a.startUserActivity(), { activityStart: {} }],
    ])("%s in manual mode sends exactly one activity frame", async (_name, signal, frame) => {
      const { adapter } = await openGemini({ manualActivityDetection: true });
      signal(adapter);
      expect(sendRealtimeInput.mock.calls).toEqual([[frame]]);
    });

    it("requestResponse() with manual mode off sends nothing and pushes no error", async () => {
      const { adapter, of } = await openGemini();
      adapter.requestResponse!();
      await sleep(0);
      expect(sendRealtimeInput).not.toHaveBeenCalled();
      expect(of("error")).toEqual([]);
    });

    it("startUserActivity() with manual mode off sends nothing and surfaces a recoverable error", async () => {
      const { adapter, of } = await openGemini();
      adapter.startUserActivity();
      await sleep(0);
      const cause = new Error("Gemini Live adapter: startUserActivity() requires manualActivityDetection");
      expect(of("error")).toEqual([{ type: "error", cause, recoverable: true }]);
      expect(sendRealtimeInput).not.toHaveBeenCalled();
    });
  });
});
