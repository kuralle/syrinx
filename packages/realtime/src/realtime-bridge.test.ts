import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ErrorCategory,
  PipelineBusImpl,
  Route,
  VoiceAgentSession,
  type DelegateResultPacket,
  type Reasoner,
  type ReasonerMessage,
  type ReasonerTurn,
  type ReasoningPart,
  type TextToSpeechAudioPacket,
  type VoiceAgentSessionConfig,
  type VoicePacket,
} from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

import { UUID, frameSizedPcm24k, pcmFromSamples, sleep, waitFor } from "./__tests__/test-helpers.js";
import type { RealtimeAdapter, RealtimeEvent } from "./realtime-adapter.js";
import { RealtimeBridge, type RealtimeBridgeOptions } from "./realtime-bridge.js";
import { RealtimeEventStream } from "./realtime-event-stream.js";

type InjectOptions = Parameters<RealtimeAdapter["injectToolResult"]>[2];

class FakeRealtimeAdapter implements RealtimeAdapter {
  readonly caps: RealtimeAdapter["caps"];
  readonly events = new RealtimeEventStream();
  readonly sentAudio: Uint8Array[] = [];
  readonly sentText: string[] = [];
  readonly injectedContexts: string[] = [];
  readonly cancelCalls: number[] = [];
  readonly injectedToolResults: Array<{ toolId: string; text: string; opts?: InjectOptions }> = [];
  requestResponseCalls = 0;

  constructor(caps?: Partial<RealtimeAdapter["caps"]>) {
    this.caps = {
      inputSampleRateHz: 24_000,
      outputSampleRateHz: 24_000,
      supportsConcurrentToolAudio: true,
      supportsTruncate: true,
      emitsServerSpeechStarted: true,
      ...caps,
    };
  }

  async open(): Promise<void> {}

  sendAudio(pcm16: Uint8Array): void {
    this.sentAudio.push(pcm16);
  }

  sendText(text: string): void {
    this.sentText.push(text);
  }

  injectContext(text: string): void {
    this.injectedContexts.push(text);
  }

  requestResponse(): void {
    this.requestResponseCalls += 1;
  }

  cancelResponse(audioEndMs: number): void {
    this.cancelCalls.push(audioEndMs);
  }

  injectToolResult(toolId: string, text: string, opts?: InjectOptions): void {
    this.injectedToolResults.push({ toolId, text, opts });
  }

  async close(): Promise<void> {
    this.events.close();
  }

  emit(...events: RealtimeEvent[]): void {
    for (const event of events) this.events.push(event);
  }

  callDelegate(toolId: string, args: Record<string, unknown> = { query: "q" }): void {
    this.emit({ type: "tool_call", toolId, toolName: "consult_knowledge", args });
  }

  startDelegateTurn(toolId: string, args?: Record<string, unknown>): void {
    this.emit(STARTED);
    this.callDelegate(toolId, args);
  }

  envelope(index = 0): unknown {
    return JSON.parse(this.injectedToolResults[index]!.text);
  }
}

const STARTED: RealtimeEvent = { type: "response_started" };
const DONE: RealtimeEvent = { type: "response_done" };
const SPEECH_STARTED: RealtimeEvent = { type: "speech_started" };
const SPEECH_STOPPED: RealtimeEvent = { type: "speech_stopped" };

const said = (role: "user" | "assistant", text: string, final = true): RealtimeEvent => ({
  type: "transcript",
  role,
  text,
  final,
});

const audio = (pcm16 = frameSizedPcm24k()): RealtimeEvent => ({ type: "audio", pcm16, sampleRateHz: 24_000 });

const replying = (...parts: ReasoningPart[]): Reasoner => ({
  stream: async function* () {
    yield* parts;
  },
});

const delta = (text: string): ReasoningPart => ({ type: "text-delta", text });
const finish = (text: string, reason: "stop" | "length" = "stop"): ReasoningPart => ({ type: "finish", reason, text });

function hangingReasoner() {
  const delegate = {
    signal: undefined as AbortSignal | undefined,
    completed: false,
    reasoner: {
      stream: ({ signal }) => {
        delegate.signal = signal;
        return (async function* () {
          await sleep(60_000);
          delegate.completed = true;
          yield finish("unwanted late answer");
        })();
      },
    } satisfies Reasoner,
  };
  return delegate;
}

const frameDurationMs = (frame: TextToSpeechAudioPacket): number =>
  (frame.audio.byteLength / 2 / frame.sampleRateHz) * 1000;

describe("RealtimeBridge", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  async function openBridge({
    caps,
    reasoner,
    ...opts
  }: RealtimeBridgeOptions & { caps?: Partial<RealtimeAdapter["caps"]>; reasoner?: Reasoner } = {}) {
    const adapter = new FakeRealtimeAdapter(caps);
    const bridge = new RealtimeBridge(adapter, reasoner, undefined, opts);
    const pushed: Array<{ route: Route; packet: VoicePacket }> = [];
    const bus = new PipelineBusImpl({ onPacket: (route, packet) => { pushed.push({ route, packet }); } });
    const started = bus.start();
    closers.push(async () => {
      await bridge.close();
      bus.stop();
      await started;
    });
    await bridge.initialize(bus, {});
    return { adapter, bridge, bus, pushed };
  }

  async function openSession(config: Partial<VoiceAgentSessionConfig>, reasoner?: Reasoner) {
    const adapter = new FakeRealtimeAdapter();
    const session = new VoiceAgentSession({ plugins: {}, ...config });
    session.registerPlugin("realtime", new RealtimeBridge(adapter, reasoner));
    const latencies: unknown[] = [];
    session.on("turn_latency", (event) => { latencies.push(event); });
    closers.push(() => session.close());
    await session.start();
    return { adapter, session, bus: session.bus, latencies };
  }

  const openInterruptibleSession = (reasoner: Reasoner) =>
    openSession({ plugins: { realtime: {} }, endpointingOwner: "timer", minInterruptionMs: 0 }, reasoner);

  it("keeps the call through errors that good replies separate, and counts no recovery as an error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { adapter, session, bus } = await openSession({ endpointingOwner: "timer" });
    const completed = collectPackets(bus, "assistant.response_completed");
    const errors = collectPackets(bus, "llm.error");
    const dropped: RealtimeEvent = { type: "error", cause: new Error("dropped"), recoverable: true };
    for (let round = 1; round <= 4; round += 1) {
      adapter.emit(dropped, { ...dropped, recovered: true }, STARTED, audio(), said("assistant", "Yes."), DONE);
      await waitFor(() => completed.length === round);
    }
    await sleep(300);
    expect(errors).toHaveLength(8);
    expect(session.state).toBe("ready");
  });

  it("finishes the reply it has begun and stops listening when the call is ending", async () => {
    const { adapter, session, bus } = await openSession({ endpointingOwner: "timer" });
    const interruptions = collectPackets(bus, "interrupt.detected");
    const frames = collectPackets(bus, "tts.audio");
    let isClosed = false;
    session.on("closed", () => { isClosed = true; });
    adapter.emit(STARTED);
    await sleep(20);
    pushPacket(bus, "session.disconnect", "x", { reason: "done" });
    await sleep(20);
    pushPacket(bus, "user.audio_received", "u", { audio: new Uint8Array(640), sampleRateHz: 16_000 });
    adapter.emit(audio(frameSizedPcm24k()), SPEECH_STARTED);
    await sleep(5);
    expect(isClosed).toBe(false);
    expect(adapter.sentAudio).toEqual([]);
    adapter.emit(said("assistant", "Goodbye."), DONE);
    await waitFor(() => isClosed);
    expect(frames.length).toBeGreaterThan(0);
    expect(interruptions).toEqual([]);
  });

  it("closes at once when a typed question has been answered", async () => {
    const { adapter, session, bus } = await openSession({ endpointingOwner: "timer" });
    const completed = collectPackets(bus, "assistant.response_completed");
    const closed = new Promise<number>((resolve) => { session.on("closed", ({ tsMs }) => resolve(tsMs)); });
    pushPacket(bus, "user.text_received", "typed-1", { text: "hello" });
    await waitFor(() => adapter.sentText.length === 1);
    adapter.emit(STARTED, audio(), said("assistant", "Hi."), DONE);
    await waitFor(() => completed.length === 1);
    await sleep(100);
    const askedAtMs = Date.now();
    pushPacket(bus, "session.disconnect", "x", { reason: "done" });
    expect((await closed) - askedAtMs).toBeLessThan(1_000);
  });

  it("forwards silent context to the adapter without creating a response", () => {
    const adapter = new FakeRealtimeAdapter();
    new RealtimeBridge(adapter).injectContext("Correction: use the verified deadline.");
    expect(adapter.injectedContexts).toEqual(["Correction: use the verified deadline."]);
    expect(adapter.requestResponseCalls).toBe(0);
  });

  it("maps one turn to turn.change → tts.audio → user.turn_committed → tts.end with one contextId", async () => {
    const { adapter, bus } = await openBridge();
    const turnChanges = collectPackets(bus, "turn.change");
    const frames = collectPackets(bus, "tts.audio");
    const commits = collectPackets(bus, "user.turn_committed");
    const ends = collectPackets(bus, "tts.end");

    pushPacket(bus, "user.audio_received", "transport-turn", { audio: pcmFromSamples([100, 200, 300, 400]) });
    adapter.emit(STARTED, audio(), said("user", "hello there"), DONE);
    await waitFor(() => ends.length > 0);

    expect(turnChanges).toHaveLength(1);
    const contextId = turnChanges[0]!.contextId;
    expect(contextId.length).toBeGreaterThan(0);
    expect(commits.map((packet) => packet.contextId)).toEqual([contextId]);
    expect(ends.map((packet) => packet.contextId)).toEqual([contextId]);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => frame.contextId === contextId)).toBe(true);
    expect(frames.every((frame) => frame.sampleRateHz === 16_000)).toBe(true);
    expect(frames.every((frame) => frameDurationMs(frame) <= 20)).toBe(true);
    expect(adapter.sentAudio.length).toBeGreaterThan(0);
  });

  it("forwards a user.text_received turn to adapter.sendText (typed input), ignoring blank text", async () => {
    const { adapter, bus } = await openBridge();
    pushPacket(bus, "user.text_received", "transport-turn", { text: "when is the late-add deadline?" });
    pushPacket(bus, "user.text_received", "transport-turn", { text: "   " });
    await waitFor(() => adapter.sentText.length > 0);
    expect(adapter.sentText).toEqual(["when is the late-add deadline?"]);
  });

  it("with syrinxTurns, eos.turn_complete calls adapter.requestResponse exactly once", async () => {
    const { adapter, bus } = await openBridge({ syrinxTurns: true });
    pushPacket(bus, "eos.turn_complete", "user-turn");
    await waitFor(() => adapter.requestResponseCalls >= 1);
    expect(adapter.requestResponseCalls).toBe(1);
  });

  it("without syrinxTurns, eos.turn_complete does not call adapter.requestResponse", async () => {
    const { adapter, bus } = await openBridge();
    pushPacket(bus, "eos.turn_complete", "user-turn");
    await sleep(30);
    expect(adapter.requestResponseCalls).toBe(0);
  });

  it("syrinxTurns+textOnly: response_done does not re-trigger requestResponse via eos.turn_complete", async () => {
    const { adapter, bus } = await openBridge({ textOnly: true, syrinxTurns: true });
    pushPacket(bus, "eos.turn_complete", "user-turn");
    await waitFor(() => adapter.requestResponseCalls >= 1);
    expect(adapter.requestResponseCalls).toBe(1);
    adapter.emit(STARTED, said("assistant", "hi"), DONE);
    await sleep(50);
    expect(adapter.requestResponseCalls).toBe(1);
  });

  it("mints a fresh UUID contextId for each response_started (R1, R-04)", async () => {
    const { adapter, bus } = await openBridge();
    const turnChanges = collectPackets(bus, "turn.change");
    adapter.emit(STARTED, DONE, STARTED, DONE);
    await waitFor(() => turnChanges.length >= 2);
    expect(turnChanges[0]!.contextId).toMatch(UUID);
    expect(turnChanges[0]!.contextId).not.toBe(turnChanges[1]!.contextId);
    expect(turnChanges[1]!.previousContextId).toBe(turnChanges[0]!.contextId);
  });

  describe("delegate", () => {
    const answerText = "Submit the Late Add Petition via the Student Relations portal.";

    it.each<[string, ReasoningPart[], RealtimeBridgeOptions, { response_text: string; render?: string }]>([
      ["finish.text when the Reasoner yields no deltas (R-08)", [finish(answerText)], {}, { response_text: answerText }],
      [
        "accumulated text when the finish reason is length (R-08)",
        [delta("Partial "), finish("Partial answer truncated", "length")],
        {},
        { response_text: "Partial " },
      ],
      [
        "the render directive when configured (G1/WBS-2)",
        [finish("The fee is 5000 rupees.")],
        { renderDirective: "translate_faithfully" },
        { response_text: "The fee is 5000 rupees.", render: "translate_faithfully" },
      ],
    ])("injects an envelope with %s", async (_name, parts, opts, expected) => {
      const { adapter, bus } = await openBridge({ reasoner: replying(...parts), ...opts });
      const toolResults = collectPackets(bus, "llm.tool_result");
      adapter.startDelegateTurn("call_delegate_1");
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(toolResults.map((packet) => packet.result)).toEqual([expected.response_text]);
      expect(adapter.injectedToolResults[0]!.toolId).toBe("call_delegate_1");
      expect(adapter.envelope()).toEqual({ ...expected, require_repeat_verbatim: true });
    });

    it('G1/WBS-2: toolResultFormat "string" opts out to the raw answer (pre-RFC behavior)', async () => {
      const { adapter } = await openBridge({ reasoner: replying(finish("raw answer")), toolResultFormat: "string" });
      adapter.startDelegateTurn("call_env_2");
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(adapter.injectedToolResults[0]!.text).toBe("raw answer");
    });

    it("G2/WBS-1: emits delegate.query then a grounded delegate.result on the Background route", async () => {
      const { adapter, pushed } = await openBridge({
        reasoner: replying(
          { type: "tool-call", toolId: "rag-1", toolName: "retrieve", args: { q: "deadline" } },
          { type: "tool-result", toolId: "rag-1", toolName: "retrieve", result: "chunk" },
          delta("The deadline is March 31."),
          finish("The deadline is March 31."),
        ),
      });
      const query = "When is the exam registration deadline?";
      const background = () => pushed.filter(({ packet }) => packet.kind.startsWith("delegate."));
      adapter.startDelegateTurn("call_obs_1", { query });
      await waitFor(() => adapter.injectedToolResults.length === 1 && background().length === 2);

      expect(background().map(({ route }) => route)).toEqual([Route.Background, Route.Background]);
      const [asked, result] = background().map(({ packet }) => packet);
      const call = { query, toolId: "call_obs_1", toolName: "consult_knowledge" };
      expect(asked).toMatchObject({ kind: "delegate.query", ...call });
      expect(asked!.contextId).toBeTruthy();
      expect(result).toMatchObject({
        kind: "delegate.result",
        ...call,
        answer: "The deadline is March 31.",
        grounded: true,
        contextId: asked!.contextId,
      });
      expect((result as DelegateResultPacket).durationMs).toBeGreaterThanOrEqual(0);
    });

    it("emits per-pass conversation metrics for delegated tool loops", async () => {
      const { adapter, pushed } = await openBridge({
        reasoner: replying(
          { type: "tool-call", toolId: "rag-1", toolName: "retrieve", args: { q: "fees" } },
          { type: "tool-result", toolId: "rag-1", toolName: "retrieve", result: "ten dollars" },
          delta("The fee is ten dollars."),
          finish("The fee is ten dollars."),
        ),
      });
      adapter.startDelegateTurn("call_metrics_1");
      await waitFor(() => adapter.injectedToolResults.length === 1);

      const metrics = pushed
        .filter(({ packet }) => packet.kind === "metric.conversation")
        .map(({ packet }) => packet as VoicePacket & { name: string; value: string });
      const ttfts = metrics.filter((metric) => metric.name === "llm.pass_ttft_ms");
      expect(metrics.filter((metric) => metric.name === "llm.call_started")).toHaveLength(2);
      expect(ttfts).toHaveLength(2);
      expect(ttfts.every((metric) => Number(metric.value) >= 0)).toBe(true);
    });

    it("G2/WBS-1: delegate.result grounded=false when the reasoner used no tool", async () => {
      const { adapter, bus } = await openBridge({ reasoner: replying(delta("From memory."), finish("From memory.")) });
      const results = collectPackets(bus, "delegate.result");
      adapter.startDelegateTurn("call_obs_2");
      await waitFor(() => results.length === 1);
      expect(results[0]!.grounded).toBe(false);
    });

    it("surfaces control parts and continues to the delegate result", async () => {
      const control = { name: "handoff", payload: { targetAgent: "billing" } };
      const { adapter, bus } = await openBridge({
        reasoner: replying({ type: "control", ...control }, delta("Billing can help."), finish("Billing can help.")),
      });
      const results = collectPackets(bus, "delegate.result");
      adapter.startDelegateTurn("call_control");
      await waitFor(() => results.length === 2);
      expect(results[0]).toMatchObject({ control });
      expect(results[1]).toMatchObject({ answer: "Billing can help." });
      expect(adapter.injectedToolResults[0]!.text).toContain("Billing can help.");
    });

    it("forwards a client-message part straight to the wire, bypassing the delegate tool-result relay", async () => {
      const { adapter, bus } = await openBridge({
        reasoner: replying(
          { type: "client-message", payload: { card: "invoice" } },
          delta("Here is your invoice."),
          finish("Here is your invoice."),
        ),
      });
      const clientMessages = collectPackets(bus, "llm.client_message");
      const results = collectPackets(bus, "delegate.result");
      adapter.startDelegateTurn("call_cm");
      await waitFor(() => results.length === 1);
      expect(clientMessages).toEqual([
        expect.objectContaining({ kind: "llm.client_message", payload: { card: "invoice" } }),
      ]);
      expect(adapter.injectedToolResults[0]!.text).not.toContain("card");
      expect(results[0]).toMatchObject({ answer: "Here is your invoice." });
    });

    it("surfaces a blocked part as a safe terminal delegate result", async () => {
      const blocked = { userFacingMessage: "I cannot help with that request.", payload: { moderator: "safety" } };
      const { adapter, bus } = await openBridge({ reasoner: replying({ type: "blocked", ...blocked }) });
      const results = collectPackets(bus, "delegate.result");
      adapter.startDelegateTurn("call_blocked");
      await waitFor(() => results.length === 1);
      expect(results[0]).toMatchObject({ answer: blocked.userFacingMessage, blocked });
      expect(adapter.injectedToolResults[0]!.text).toContain(blocked.userFacingMessage);
    });

    it.each<[string, ReasoningPart, boolean]>([
      ["a recoverable error", { type: "error", cause: new Error("rate limited"), recoverable: true }, true],
      ["a nonrecoverable error", { type: "error", cause: new Error("auth failed"), recoverable: false }, false],
      ["a suspended Reasoner", { type: "suspended", runId: "run-1", payload: { step: "approval" } }, false],
    ])("R-08: %s surfaces llm.error and a query but no result or injected answer", async (_name, part, recoverable) => {
      const { adapter, bus } = await openBridge({ reasoner: replying(part) });
      const queries = collectPackets(bus, "delegate.query");
      const results = collectPackets(bus, "delegate.result");
      const toolResults = collectPackets(bus, "llm.tool_result");
      const errors = collectPackets(bus, "llm.error");
      adapter.startDelegateTurn("call_failed");
      await waitFor(() => errors.length === 1);
      expect(errors[0]!.isRecoverable).toBe(recoverable);
      expect(queries).toHaveLength(1);
      expect(results).toHaveLength(0);
      expect(toolResults).toHaveLength(0);
      expect(adapter.injectedToolResults).toHaveLength(0);
    });

    it("R-07: mismatched tool_call name emits recoverable llm.error instead of silent ignore", async () => {
      const { adapter, bus } = await openBridge({ reasoner: replying(finish("never called")) });
      const errors = collectPackets(bus, "llm.error");
      adapter.emit(STARTED, { type: "tool_call", toolId: "call_wrong", toolName: "wrong_tool", args: { query: "test" } });
      await waitFor(() => errors.length === 1);
      expect(errors[0]!.isRecoverable).toBe(true);
      expect(errors[0]!.cause.message).toContain("wrong_tool");
      expect(adapter.injectedToolResults).toHaveLength(0);
    });

    it("R-08: a tool_call missing the query argument emits recoverable error, never calls reasoner", async () => {
      const stream = vi.fn(replying(finish("should not run")).stream);
      const { adapter, bus } = await openBridge({ reasoner: { stream } });
      const errors = collectPackets(bus, "llm.error");
      adapter.startDelegateTurn("call_noarg", { question: "wrong arg name" });
      await waitFor(() => errors.length === 1);
      expect(errors[0]!.isRecoverable).toBe(true);
      expect(errors[0]!.cause.message).toContain("query");
      expect(errors[0]!.category).toBe(ErrorCategory.InvalidInput);
      expect(stream).not.toHaveBeenCalled();
      expect(adapter.injectedToolResults).toHaveLength(0);
    });

    it("passes contextProvider messages (R-09) and the full tool-call args (R-11) to the Reasoner", async () => {
      const prior: ReasonerMessage[] = [
        { role: "user", content: "prior question" },
        { role: "assistant", content: "prior answer" },
      ];
      const args = { query: "What's the deadline?", reply_language: "si" };
      const stream = vi.fn(replying(finish("with context")).stream);
      const { adapter } = await openBridge({ reasoner: { stream }, contextProvider: () => prior });
      adapter.startDelegateTurn("call_ctx", args);
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(stream.mock.calls[0]![0].messages).toEqual(prior);
      expect(stream.mock.calls[0]![0].toolArgs).toEqual(args);
    });

    it("NON_BLOCKING: acks with WHEN_IDLE+willContinue immediately, then injects the answer with INTERRUPT", async () => {
      let releaseAnswer: (() => void) | undefined;
      const reasoner: Reasoner = {
        stream: async function* () {
          await new Promise<void>((resolve) => { releaseAnswer = resolve; });
          yield finish("the answer");
        },
      };
      const { adapter } = await openBridge({
        caps: { supportsToolBehavior: true },
        reasoner,
        delegateBehavior: "NON_BLOCKING",
      });
      adapter.startDelegateTurn("call_nb_ack");
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(adapter.injectedToolResults[0]!.toolId).toBe("call_nb_ack");
      expect(adapter.injectedToolResults[0]!.opts).toEqual({ scheduling: "WHEN_IDLE", willContinue: true });
      expect(adapter.envelope()).toMatchObject({
        response_text: "Still working on it. Briefly tell the caller you are checking, then wait for the answer.",
      });

      releaseAnswer?.();
      await waitFor(() => adapter.injectedToolResults.length === 2);
      expect(adapter.injectedToolResults[1]!.opts).toEqual({ scheduling: "INTERRUPT" });
      expect(adapter.envelope(1)).toMatchObject({ response_text: "the answer" });
    });

    it("NON_BLOCKING: delegateAnswerScheduling overrides the terminal inject's scheduling", async () => {
      const { adapter } = await openBridge({
        caps: { supportsToolBehavior: true },
        reasoner: replying(finish("when idle answer")),
        delegateBehavior: "NON_BLOCKING",
        delegateAnswerScheduling: "WHEN_IDLE",
      });
      adapter.startDelegateTurn("call_nb_idle");
      await waitFor(() => adapter.injectedToolResults.length === 2);
      expect(adapter.injectedToolResults[1]!.opts).toEqual({ scheduling: "WHEN_IDLE" });
    });

    it("NON_BLOCKING is ignored (blocking, byte-for-byte) when the adapter lacks supportsToolBehavior", async () => {
      const { adapter } = await openBridge({
        reasoner: replying(finish("blocking answer")),
        delegateBehavior: "NON_BLOCKING",
      });
      adapter.startDelegateTurn("call_no_cap");
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(adapter.injectedToolResults[0]!.opts).toBeUndefined();
      expect(adapter.envelope()).toMatchObject({ response_text: "blocking answer" });
    });

    it("NON_BLOCKING: suppresses the terminal inject after tool_call_cancelled even if the reasoner ignores abort", async () => {
      let hasAnswered = false;
      const { adapter } = await openBridge({
        caps: { supportsToolBehavior: true },
        reasoner: {
          stream: async function* ({ signal }) {
            await waitFor(() => signal.aborted);
            hasAnswered = true;
            yield finish("late answer after cancel");
          },
        },
        delegateBehavior: "NON_BLOCKING",
      });
      adapter.startDelegateTurn("call_nb_cancel");
      await waitFor(() => adapter.injectedToolResults.length === 1);
      adapter.emit({ type: "tool_call_cancelled", toolIds: ["call_nb_cancel"] });
      await waitFor(() => hasAnswered);
      await sleep(20);
      expect(adapter.injectedToolResults).toHaveLength(1);
    });
  });

  describe("front tools", () => {
    it("R-10: routes a non-delegate tool call to onFrontToolCall and injects its result (no error)", async () => {
      const onFrontToolCall = vi.fn(() => "acknowledged");
      const { adapter, bus } = await openBridge({
        reasoner: replying(finish("delegate not called")),
        onFrontToolCall,
      });
      const errors = collectPackets(bus, "llm.error");
      const call = { toolId: "call_front", toolName: "wait_for_user", args: { reason: "hold music" } };
      adapter.emit(STARTED, { type: "tool_call", ...call });
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(onFrontToolCall.mock.calls).toEqual([[call]]);
      expect(adapter.injectedToolResults[0]).toEqual({ toolId: "call_front", text: "acknowledged" });
      expect(errors).toEqual([]);
    });

    it("a slow onFrontToolCall does not delay draining the next adapter event (front tools run off the pump)", async () => {
      let releaseFrontTool: (() => void) | undefined;
      const { adapter, bus } = await openBridge({
        onFrontToolCall: () => new Promise<string>((resolve) => { releaseFrontTool = () => resolve("done"); }),
      });
      const interrupts = collectPackets(bus, "interrupt.detected");
      adapter.emit(
        STARTED,
        { type: "tool_call", toolId: "call_slow_front", toolName: "wait_for_user", args: {} },
        SPEECH_STARTED,
      );
      await waitFor(() => interrupts.length >= 1);
      expect(adapter.injectedToolResults).toHaveLength(0);

      releaseFrontTool?.();
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(adapter.injectedToolResults[0]).toEqual({ toolId: "call_slow_front", text: "done", opts: undefined });
    });
  });

  it("pushes exactly one usage.recorded packet on Route.Background for a native turn carrying usage", async () => {
    const { adapter, pushed } = await openBridge();
    const usage = { inputTokens: 120, outputTokens: 45, totalTokens: 165 };
    const recorded = () => pushed.filter(({ packet }) => packet.kind === "usage.recorded");
    adapter.emit(STARTED, { type: "response_done", usage });
    await waitFor(() => recorded().length >= 1);
    await sleep(20);
    expect(recorded()).toEqual([
      { route: Route.Background, packet: expect.objectContaining({ kind: "usage.recorded", stage: "llm", ...usage }) },
    ]);
  });

  it("pushes vad.speech_ended when the realtime provider reports speech stopped", async () => {
    const { adapter, bus } = await openBridge();
    const ended = collectPackets(bus, "vad.speech_ended");
    adapter.emit(SPEECH_STOPPED, STARTED);
    await waitFor(() => ended.length === 1);
    expect(ended[0]).toMatchObject({
      kind: "vad.speech_ended",
      contextId: expect.any(String),
      timestampMs: expect.any(Number),
    });
  });

  it("streams native assistant transcript deltas onto the llm bus before response completion", async () => {
    const { adapter, bus } = await openBridge();
    const deltas = collectPackets(bus, "llm.delta");
    adapter.emit(STARTED, said("assistant", "The fee is ten dollars.", false));
    await waitFor(() => deltas.length === 1);
    expect(deltas[0]).toMatchObject({ kind: "llm.delta", text: "The fee is ten dollars." });
  });

  it.each([
    [
      "a final-only transcript (R-13, client captions data)",
      [said("assistant", "The deadline is March 31.")],
      ["The deadline is March 31."],
      "The deadline is March 31.",
    ],
    [
      "a delta-only transcript (Gemini Live: no final transcript event)",
      ["The capital", " of France", " is", " Paris."].map((text) => said("assistant", text, false)),
      ["The capital", " of France", " is", " Paris."],
      "The capital of France is Paris.",
    ],
    [
      "the final transcript over deltas (OpenAI: deltas + final, no double-count)",
      [
        said("assistant", "Let me ", false),
        said("assistant", "check that.", false),
        said("assistant", "Let me check that."),
      ],
      ["Let me ", "check that."],
      "Let me check that.",
    ],
  ])("surfaces %s as llm.delta/llm.done", async (_name, transcript, expectedDeltas, expectedText) => {
    const { adapter, bus } = await openBridge();
    const deltas = collectPackets(bus, "llm.delta");
    const dones = collectPackets(bus, "llm.done");
    adapter.emit(STARTED, ...transcript, DONE);
    await waitFor(() => dones.length === 1);
    expect(deltas.map((packet) => packet.text)).toEqual(expectedDeltas);
    expect(dones[0]!.text).toBe(expectedText);
  });

  it("R-12: coalesces tiny audio deltas and never emits odd-length tts.audio", async () => {
    const { adapter, bus } = await openBridge();
    const frames = collectPackets(bus, "tts.audio");
    adapter.emit(STARTED, audio(new Uint8Array([1, 2])), audio(new Uint8Array([3, 4])));
    expect(frames).toHaveLength(0);
    adapter.emit(audio(new Uint8Array([5])));
    expect(frames).toHaveLength(0);
    adapter.emit(DONE);
    await waitFor(() => frames.length > 0);
    expect(frames.every((frame) => frame.audio.byteLength % 2 === 0)).toBe(true);
    expect(frames.every((frame) => frame.audio.byteLength <= 640 || frameDurationMs(frame) <= 20)).toBe(true);
  });

  it("R-13: adapter event handler throw emits llm.error; adapter close exits quietly", async () => {
    const { adapter, bridge, bus } = await openBridge();
    const errors = collectPackets(bus, "llm.error");
    const uuidSpy = vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
      throw new Error("handler boom");
    });
    try {
      adapter.emit(STARTED);
      await waitFor(() => errors.length === 1);
      expect(errors[0]!.isRecoverable).toBe(false);
      expect(errors[0]!.cause.message).toBe("handler boom");
    } finally {
      uuidSpy.mockRestore();
    }
    await bridge.close();
    expect(errors).toHaveLength(1);
  });

  it("does not emit interrupt.detected when emitsServerSpeechStarted is false", async () => {
    const { adapter, bus } = await openBridge({ caps: { emitsServerSpeechStarted: false } });
    const interrupts = collectPackets(bus, "interrupt.detected");
    adapter.emit(STARTED, SPEECH_STARTED);
    await sleep(50);
    expect(interrupts).toHaveLength(0);
  });

  describe("barge-in and cancellation", () => {
    it("double-barge-in: second turn tts.audio is not dropped after barge-in (R1, R3)", async () => {
      const delegate = hangingReasoner();
      const { adapter, bus } = await openInterruptibleSession(delegate.reasoner);
      const turnChanges = collectPackets(bus, "turn.change");
      const recorded = collectPackets(bus, "record.assistant_audio");
      const interruptTts = collectPackets(bus, "interrupt.tts");
      const startTurn = async (nth: number): Promise<string> => {
        adapter.emit(STARTED);
        await waitFor(() => turnChanges.length >= nth);
        return turnChanges[nth - 1]!.contextId;
      };
      const heard = (contextId: string) => recorded.some((p) => !p.truncate && p.contextId === contextId);

      const contextA = await startTurn(1);
      adapter.emit(audio(pcmFromSamples([100, 200, 300, 400])), SPEECH_STARTED);
      await waitFor(() => interruptTts.length >= 1);
      expect(adapter.cancelCalls.length).toBeGreaterThanOrEqual(1);
      expect(interruptTts[0]!.contextId).toBe(contextA);
      adapter.emit(DONE);

      const contextB = await startTurn(2);
      expect(contextB).not.toBe(contextA);
      adapter.emit(audio());
      await waitFor(() => heard(contextB));
      adapter.emit(SPEECH_STARTED);
      await waitFor(() => interruptTts.length >= 2);
      expect(adapter.cancelCalls.length).toBeGreaterThanOrEqual(2);
      adapter.emit(DONE);

      const contextC = await startTurn(3);
      adapter.emit(audio());
      await waitFor(() => heard(contextC));

      const contextDelegate = await startTurn(4);
      adapter.callDelegate("call_barge_delegate");
      await waitFor(() => delegate.signal !== undefined);
      pushPacket(bus, "interrupt.tts", contextDelegate);
      await waitFor(() => delegate.signal!.aborted);
    });

    it("the next delegate waits for a tool that an interrupted one started, and reads its result", async () => {
      const seen: ReasonerTurn[] = [];
      let finishRefund = (): void => {};
      const reasoner: Reasoner = {
        stream: async function* (turn) {
          seen.push(turn);
          if (seen.length > 1) return yield { type: "finish", reason: "stop", text: "It is refunded." };
          yield { type: "tool-call", toolId: "c1", toolName: "refund", args: { order: 7 } };
          await new Promise<void>((resolve) => (finishRefund = resolve));
          yield { type: "tool-result", toolId: "c1", toolName: "refund", result: "refunded 40" };
        },
      };
      const { adapter, bus } = await openInterruptibleSession(reasoner);
      const turnChanges = collectPackets(bus, "turn.change");
      adapter.emit(STARTED);
      await waitFor(() => turnChanges.length >= 1);
      adapter.callDelegate("first");
      await waitFor(() => seen.length === 1);
      pushPacket(bus, "interrupt.tts", turnChanges[0]!.contextId);
      await waitFor(() => seen[0]!.signal.aborted);
      adapter.callDelegate("second");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(seen).toHaveLength(1);

      finishRefund();
      await waitFor(() => adapter.injectedToolResults.length === 1);
      expect(seen[1]!.messages).toEqual([
        { role: "assistant", content: "", toolCallId: "c1", toolName: "refund", toolArgs: { order: 7 } },
        { role: "tool", content: "refunded 40", toolCallId: "c1", toolName: "refund" },
      ]);
    });

    async function openRunningDelegate(toolId: string, ...beforeCall: RealtimeEvent[]) {
      const delegate = hangingReasoner();
      const { adapter, bus } = await openInterruptibleSession(delegate.reasoner);
      const turnChanges = collectPackets(bus, "turn.change");
      adapter.emit(STARTED);
      await waitFor(() => turnChanges.length >= 1);
      adapter.emit(...beforeCall);
      adapter.callDelegate(toolId);
      await waitFor(() => delegate.signal !== undefined);
      expect(delegate.signal!.aborted).toBe(false);
      return { adapter, bus, delegate };
    }

    it("BUG1: a barge-in DURING the reasoner gap fires interrupt.detected and aborts the unfinished delegate", async () => {
      const { adapter, bus, delegate } = await openRunningDelegate("call_gap_delegate", audio());
      const interruptDetected = collectPackets(bus, "interrupt.detected");
      adapter.emit(SPEECH_STARTED);
      await waitFor(() => interruptDetected.length >= 1);
      await waitFor(() => delegate.signal!.aborted);
      expect(delegate.completed).toBe(false);
    });

    it("aborts the reasoner when the front model reports tool_call_cancelled, and never answers it", async () => {
      const { adapter, delegate } = await openRunningDelegate("call_cancelled_by_gemini");
      adapter.emit({ type: "tool_call_cancelled", toolIds: ["call_cancelled_by_gemini"] });
      await waitFor(() => delegate.signal!.aborted);
      expect(delegate.completed).toBe(false);
      expect(adapter.injectedToolResults).toEqual([]);
    });

    it("ignores a tool_call_cancelled naming an id that is not the in-flight delegate's", async () => {
      const { adapter, delegate } = await openRunningDelegate("call_still_running");
      adapter.emit({ type: "tool_call_cancelled", toolIds: ["some_other_unrelated_call"] });
      await sleep(20);
      expect(delegate.signal!.aborted).toBe(false);
    });
  });

  describe("textOnly", () => {
    it("streams assistant transcript deltas as llm.delta in order as they arrive", async () => {
      const { adapter, bus } = await openBridge({ textOnly: true });
      const deltas = collectPackets(bus, "llm.delta");
      const texts = ["The capital", " of France", " is Paris."];
      adapter.emit(STARTED, ...texts.map((text) => said("assistant", text, false)));
      await waitFor(() => deltas.length === 3);
      expect(deltas.map((packet) => packet.text)).toEqual(texts);
    });

    it("final assistant transcript pushes llm.done and no full-text llm.delta", async () => {
      const { adapter, bus } = await openBridge({ textOnly: true });
      const deltas = collectPackets(bus, "llm.delta");
      const dones = collectPackets(bus, "llm.done");
      adapter.emit(
        STARTED,
        said("assistant", "Hello ", false),
        said("assistant", "world.", false),
        said("assistant", "Hello world."),
      );
      await waitFor(() => dones.length === 1);
      expect(deltas.map((packet) => packet.text)).toEqual(["Hello ", "world."]);
      expect(dones.map((packet) => packet.text)).toEqual(["Hello world."]);
    });

    it("provider audio events push no tts.audio", async () => {
      const { adapter, bus } = await openBridge({ textOnly: true });
      const frames = collectPackets(bus, "tts.audio");
      adapter.emit(STARTED, audio(), DONE);
      await sleep(30);
      expect(frames).toHaveLength(0);
    });

    it("response_done does not re-emit assistant llm.delta and does not emit tts.end", async () => {
      const { adapter, bus } = await openBridge({ textOnly: true });
      const deltas = collectPackets(bus, "llm.delta");
      const dones = collectPackets(bus, "llm.done");
      const ends = collectPackets(bus, "tts.end");
      const completed = collectPackets(bus, "assistant.response_completed");
      adapter.emit(STARTED, said("assistant", "Streamed.", false), said("assistant", "Streamed."));
      await waitFor(() => dones.length === 1);
      const deltasBeforeDone = deltas.length;

      adapter.emit(DONE);
      await waitFor(() => completed.length === 1);
      expect(deltas).toHaveLength(deltasBeforeDone);
      expect(dones).toHaveLength(1);
      expect(ends).toHaveLength(0);
      expect(completed).toHaveLength(1);
    });
  });

  describe("dual timeline", () => {
    const TIMELINE = [
      "eos.turn_complete",
      "vad.speech_ended",
      "stt.result",
      "user.turn_committed",
      "turn.change",
      "assistant.response_started",
      "llm.done",
      "assistant.response_completed",
      "assistant.response_interrupted",
      "tts.end",
    ];

    type TimelinePacket = VoicePacket & {
      readonly exchangeId?: string;
      readonly turnId?: string;
      readonly responseId?: string;
      readonly text?: string;
      readonly isTurnFinal?: boolean;
      readonly playedOutMs?: number;
    };

    async function openTimeline(opts: RealtimeBridgeOptions = {}) {
      const { adapter, bus } = await openBridge(opts);
      const packets: TimelinePacket[] = [];
      for (const kind of TIMELINE) bus.on(kind, (pkt) => { packets.push(pkt as TimelinePacket); });
      const of = (kind: string) => packets.filter((packet) => packet.kind === kind);
      return {
        adapter,
        bus,
        packets,
        of,
        kinds: () => packets.map((packet) => packet.kind),
        reached: (kind: string, count = 1) => waitFor(() => of(kind).length === count),
      };
    }

    it("commits the user turn before the response starts when the transcript arrives first", async () => {
      const t = await openTimeline();
      t.adapter.emit(
        SPEECH_STOPPED,
        said("user", "What are the fees?"),
        STARTED,
        said("assistant", "Ten dollars."),
        DONE,
      );
      await t.reached("tts.end");

      expect(t.kinds()).toEqual([
        "vad.speech_ended",
        "stt.result",
        "user.turn_committed",
        "turn.change",
        "assistant.response_started",
        "llm.done",
        "assistant.response_completed",
        "tts.end",
      ]);
      expect(new Set(t.packets.map((packet) => packet.contextId)).size).toBe(1);
      expect(t.of("stt.result")[0]).toMatchObject({ text: "What are the fees?", isTurnFinal: true });
      const { exchangeId, responseId } = t.of("assistant.response_started")[0]!;
      expect(t.of("user.turn_committed")[0]).toMatchObject({ text: "What are the fees?", exchangeId });
      expect(t.of("assistant.response_completed")[0]).toMatchObject({ text: "Ten dollars.", exchangeId, responseId });
    });

    it("commits at the transcript when it lands mid-response, still ahead of completion", async () => {
      const t = await openTimeline();
      t.adapter.emit(SPEECH_STOPPED, STARTED, said("user", "Hello?"), DONE);
      await t.reached("assistant.response_completed");
      expect(t.of("user.turn_committed")).toHaveLength(1);
      expect(t.kinds().indexOf("user.turn_committed")).toBeLessThan(t.kinds().indexOf("assistant.response_completed"));
    });

    it("commits from speech_stopped when no transcript arrived, then fills in a late one under the same ids", async () => {
      const t = await openTimeline();
      t.adapter.emit(SPEECH_STOPPED, STARTED, DONE, said("user", "Late words."));
      await t.reached("user.turn_committed", 2);

      const [blank, late] = t.of("user.turn_committed");
      expect(blank).toMatchObject({ text: "", timestampMs: t.of("vad.speech_ended")[0]!.timestampMs });
      expect(late).toMatchObject({ text: "Late words.", exchangeId: blank!.exchangeId, turnId: blank!.turnId });
      expect(t.of("stt.result").every((packet) => packet.isTurnFinal === true)).toBe(true);
      expect(t.kinds().indexOf("user.turn_committed")).toBeLessThan(t.kinds().indexOf("assistant.response_completed"));
    });

    it("commits accumulated transcript fragments when the provider never marks one final", async () => {
      const t = await openTimeline();
      t.adapter.emit(said("user", "What", false), said("user", " time is it?", false), STARTED, DONE);
      await t.reached("assistant.response_completed");
      expect(t.of("user.turn_committed").map((packet) => packet.text)).toEqual(["What time is it?"]);
    });

    it("does not invent a user turn for a greeting", async () => {
      const t = await openTimeline();
      t.adapter.emit(STARTED, said("assistant", "Hi, how can I help?"), DONE);
      await t.reached("assistant.response_completed");
      expect(t.of("user.turn_committed")).toHaveLength(0);
      expect(t.of("stt.result")).toHaveLength(0);

      t.adapter.emit(said("user", "Fees please."), STARTED);
      await t.reached("assistant.response_started", 2);
      const [greeting, answer] = t.of("assistant.response_started");
      expect(answer!.exchangeId).not.toBe(greeting!.exchangeId);
      expect(t.of("user.turn_committed")[0]!.exchangeId).toBe(answer!.exchangeId);
    });

    it("keeps a tool follow-up response in the exchange that asked for it", async () => {
      const t = await openTimeline();
      t.adapter.emit(SPEECH_STOPPED, STARTED);
      t.adapter.callDelegate("t1", {});
      t.adapter.emit(DONE, STARTED, DONE);
      await t.reached("assistant.response_completed", 2);

      const [first, second] = t.of("assistant.response_started");
      expect(second!.exchangeId).toBe(first!.exchangeId);
      expect(second!.responseId).not.toBe(first!.responseId);
      expect(second!.contextId).not.toBe(first!.contextId);
      expect(t.of("user.turn_committed")).toHaveLength(1);
    });

    it("reports a barge-in as assistant.response_interrupted with the played position, never as completed", async () => {
      const t = await openTimeline();
      t.adapter.emit(SPEECH_STOPPED, STARTED);
      await t.reached("assistant.response_started");
      const { contextId, responseId, exchangeId } = t.of("assistant.response_started")[0]!;
      pushPacket(t.bus, "tts.playout_progress", contextId, { playedOutMs: 340, complete: false });
      await sleep(10);
      pushPacket(t.bus, "interrupt.tts", contextId);
      await t.reached("assistant.response_interrupted");
      t.adapter.emit(DONE);
      await t.reached("tts.end");

      expect(t.of("assistant.response_interrupted")).toEqual([
        expect.objectContaining({ contextId, responseId, exchangeId, playedOutMs: 340 }),
      ]);
      expect(t.of("assistant.response_completed")).toHaveLength(0);
      expect(t.adapter.cancelCalls).toEqual([340]);
    });

    it("tells the model how much was heard when the caller cuts in after it finished generating", async () => {
      const t = await openTimeline();
      t.adapter.emit(STARTED, DONE);
      await t.reached("tts.end");
      const { contextId } = t.of("assistant.response_started")[0]!;
      pushPacket(t.bus, "tts.playout_progress", contextId, { playedOutMs: 340, complete: false });
      await sleep(10);
      pushPacket(t.bus, "interrupt.tts", contextId);
      await t.reached("assistant.response_interrupted");

      expect(t.adapter.cancelCalls).toEqual([340]);
    });

    it("leaves a fully played response completed when a later interrupt names it", async () => {
      const t = await openTimeline();
      t.adapter.emit(STARTED, DONE);
      await t.reached("tts.end");
      const { contextId } = t.of("assistant.response_started")[0]!;
      pushPacket(t.bus, "tts.playout_progress", contextId, { playedOutMs: 500, complete: true });
      await sleep(10);
      pushPacket(t.bus, "interrupt.tts", contextId);
      await sleep(20);
      expect(t.of("assistant.response_interrupted")).toHaveLength(0);
      expect(t.adapter.cancelCalls).toEqual([]);
    });

    it("correlates a typed turn with the response it triggers", async () => {
      const t = await openTimeline();
      pushPacket(t.bus, "user.text_received", "typed-1", { text: "When is the deadline?" }, 5);
      await waitFor(() => t.adapter.sentText.length === 1);
      t.adapter.emit(STARTED);
      await t.reached("assistant.response_started");

      const [commit] = t.of("user.turn_committed");
      expect(commit).toMatchObject({ contextId: "typed-1", text: "When is the deadline?" });
      expect(t.of("assistant.response_started")[0]!.exchangeId).toBe(commit!.exchangeId);
      expect(t.of("stt.result")).toHaveLength(0);
    });

    it("lets Syrinx endpointing own the commit in syrinxTurns mode", async () => {
      const t = await openTimeline({ syrinxTurns: true, textOnly: true });
      pushPacket(t.bus, "eos.turn_complete", "user-1", { text: "Hello", transcripts: [] }, 5);
      await waitFor(() => t.adapter.requestResponseCalls === 1);
      t.adapter.emit(STARTED, said("assistant", "Hi."), DONE);
      await t.reached("assistant.response_completed");

      expect(t.of("user.turn_committed")).toEqual([expect.objectContaining({ contextId: "user-1", text: "Hello" })]);
      expect(t.of("assistant.response_completed")[0]).toMatchObject({
        text: "Hi.",
        exchangeId: t.of("user.turn_committed")[0]!.exchangeId,
      });
      expect(t.of("eos.turn_complete")).toHaveLength(1);
      expect(t.of("tts.end")).toHaveLength(0);
    });
  });

  it("produces a non-empty turn-latency breakdown for a native turn", async () => {
    const { adapter, latencies } = await openSession({});
    adapter.emit(SPEECH_STOPPED, STARTED, said("assistant", "The fee is ten dollars.", false), STARTED, audio(), DONE);
    await waitFor(() => latencies.length === 1);
    expect(latencies[0]).toEqual(expect.objectContaining({
      anchor: "speech_end",
      llmTtftMs: expect.any(Number),
      textAggregationMs: expect.any(Number),
      ttsTtfbMs: expect.any(Number),
      unattributedMs: expect.any(Number),
    }));
  });

  it("anchors native turn latency on speech end and never routes the turn through eos.turn_complete", async () => {
    const { adapter, bus, latencies } = await openSession({ endpointingOwner: "timer" });
    const eos = collectPackets(bus, "eos.turn_complete");
    const responses = collectPackets(bus, "assistant.response_started");
    adapter.emit(SPEECH_STOPPED, said("user", "Fees?"), STARTED);
    await waitFor(() => responses.length > 0);
    adapter.emit(audio(), DONE);
    await waitFor(() => latencies.length === 1);
    expect(latencies[0]).toMatchObject({ anchor: "speech_end", eouDelayMs: expect.any(Number) });
    expect(eos).toHaveLength(0);
  });
});
