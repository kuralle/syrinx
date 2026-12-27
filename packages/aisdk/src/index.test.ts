import { RetryError } from "ai";
import { describe, expect, it } from "vitest";
import {
  Route,
  TURN_COMPLETION_PROMPT_MIXIN,
  type Reasoner,
  type ReasonerPrewarmContext,
  type ReasoningPart,
} from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import {
  aborted,
  finish,
  openBridge,
  pause,
  reply,
  replyParts,
  scriptedReasoner,
  sessionStore,
  streamOf,
  textDelta,
  toolCall,
  toolResult,
  waitFor,
} from "./__tests__/test-helpers.js";
import { fromStreamFactory } from "./from-ai-sdk.js";
import {
  ReasoningBridge,
  type ReasoningBridgeOptions,
  type RunPointer,
  type RunStore,
  type TurnCompletionTaggingOptions,
} from "./index.js";

const BASE_POLICY = { role: "system", content: "Base policy." } as const;

describe("ReasoningBridge", () => {
  it("lets the reasoner prepare on the caller's words before the turn ends, and still replies when that fails", async () => {
    const { reasoner, turns } = scriptedReasoner(replyParts("Ten dollars."));
    const heard: string[] = [];
    const t = await openBridge({
      ...reasoner,
      prepare: async (userTextSoFar) => {
        heard.push(userTextSoFar);
        throw new Error("search is down");
      },
    });

    pushPacket(t.bus, "stt.interim", "turn-1", { text: "what are" });
    pushPacket(t.bus, "stt.interim", "turn-1", { text: "what are" });
    pushPacket(t.bus, "stt.result", "turn-1", { text: "What are the fees?", confidence: 1 });
    pushPacket(t.bus, "stt.interim", "turn-1", { text: "For labs?" });
    await waitFor(() => heard.length === 3);
    expect(turns).toEqual([]);
    expect(heard).toEqual(["what are", "What are the fees?", "What are the fees? For labs?"]);

    t.complete("turn-1", "What are the fees? For labs?");
    await t.seen("llm.done");
    expect(t.of("llm.done")[0]!.text).toBe("Ten dollars.");
    await t.close();
  });

  it("adds transient context to the next turn without replacing or persisting the base prompt", async () => {
    const store = sessionStore("session-1", [BASE_POLICY]);
    const { reasoner, turns } = scriptedReasoner(replyParts("Acknowledged."));
    const t = await openBridge(reasoner, { sessionStore: store, sessionId: "session-1" });

    t.bridge.injectContext("Correction: use the verified deadline.");
    t.complete("turn-context", "What is the deadline?");
    await waitFor(() => turns.length === 1);

    expect(turns[0]!.messages).toEqual([
      BASE_POLICY,
      { role: "system", content: "Correction: use the verified deadline." },
    ]);
    await waitFor(() => store.load("session-1").some((message) => message.role === "assistant"));
    expect(store.load("session-1")).toEqual([
      BASE_POLICY,
      { role: "user", content: "What is the deadline?" },
      { role: "assistant", content: "Acknowledged." },
    ]);
    await t.close();
  });

  it.each([
    ["emits LLM call-count and per-pass TTFT metrics", 1, reply("Hello.")],
    [
      "counts sequential tool-loop inference passes and records each pass TTFT",
      2,
      streamOf(
        toolCall("call-1", "retrieve", { q: "fees" }),
        toolResult("call-1", "retrieve", "ten dollars"),
        textDelta("The fee is ten dollars."),
        finish("stop"),
      ),
    ],
  ])("%s", async (_name, passes, factory) => {
    const t = await openBridge(factory);
    t.complete("turn-metrics", "Hi");
    await t.seen("llm.done");
    await waitFor(() => t.metrics("llm.pass_ttft_ms").length === passes);

    expect(t.metrics("llm.call_started")).toHaveLength(passes);
    expect(t.metrics("llm.pass_ttft_ms")).toEqual(
      Array.from({ length: passes }, () =>
        expect.objectContaining({ contextId: "turn-metrics", value: expect.stringMatching(/^\d+(\.\d+)?$/) }),
      ),
    );
    await t.close();
  });

  it("emits llm.done only after a normal provider stop finish", async () => {
    const t = await openBridge(reply("Hello."));
    t.complete("turn-1", "Hi");
    await t.seen("llm.done");
    await t.close();

    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.done", contextId: "turn-1", text: "Hello." }),
    });
    expect(t.packets).toContainEqual({
      route: Route.Background,
      packet: expect.objectContaining({
        kind: "metric.conversation",
        contextId: "turn-1",
        name: "llm.finish_reason",
        value: "stop",
      }),
    });
  });

  it("G2/WBS-1: cascade turn emits delegate.query then delegate.result on the Background route", async () => {
    const t = await openBridge(
      streamOf(
        toolCall("rag-1", "retrieve", { q: "deadline" }),
        toolResult("rag-1", "retrieve", "chunk"),
        textDelta("The deadline is March 31."),
        finish("stop"),
      ),
    );
    t.complete("turn-1", "When is the deadline?");
    await t.seen("delegate.result");
    await t.close();

    const delegatePackets = t.packets.filter(({ packet }) => packet.kind.startsWith("delegate."));
    expect(delegatePackets.map(({ route }) => route)).toEqual([Route.Background, Route.Background]);
    const [query, result] = delegatePackets.map(({ packet }) => packet);
    expect(query).toMatchObject({ kind: "delegate.query", contextId: "turn-1", query: "When is the deadline?" });
    expect((query as { toolName?: string }).toolName).toBeUndefined();
    expect(result).toMatchObject({
      kind: "delegate.result",
      contextId: "turn-1",
      query: "When is the deadline?",
      answer: "The deadline is March 31.",
      grounded: true,
    });
    expect((result as unknown as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(0);
    const queryIndex = t.kinds().indexOf("delegate.query");
    expect(queryIndex).toBeGreaterThanOrEqual(0);
    expect(queryIndex).toBeLessThan(t.kinds().indexOf("llm.delta"));
  });

  it("G2/WBS-1: cascade delegate.result grounded=false without tool use", async () => {
    const t = await openBridge(reply("From memory."));
    t.complete("turn-1", "Hi");
    await t.seen("delegate.result");
    await t.close();
    expect(t.of("delegate.result")[0]).toMatchObject({ grounded: false, answer: "From memory." });
  });

  it("forwards control parts and continues to the final answer", async () => {
    const control = { name: "handoff", payload: { targetAgent: "billing" } };
    const { reasoner } = scriptedReasoner([
      { type: "control", ...control },
      ...replyParts("The billing team can help."),
    ]);
    const t = await openBridge(reasoner);
    t.complete("turn-control", "Please transfer me.");
    await t.seen("llm.done");

    expect(t.packets).toContainEqual({
      route: Route.Background,
      packet: expect.objectContaining({ kind: "delegate.result", control }),
    });
    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.done", text: "The billing team can help." }),
    });
    await t.close();
  });

  it("speaks a blocked part and ends the turn without an LLM error", async () => {
    const userFacingMessage = "I cannot help with that request.";
    const { reasoner } = scriptedReasoner([{ type: "blocked", userFacingMessage, payload: { moderator: "safety" } }]);
    const t = await openBridge(reasoner);
    t.complete("turn-blocked", "Unsafe request");
    await t.seen("llm.done");

    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.delta", text: userFacingMessage }),
    });
    expect(t.packets).toContainEqual({
      route: Route.Background,
      packet: expect.objectContaining({
        kind: "delegate.result",
        answer: userFacingMessage,
        blocked: expect.objectContaining({ userFacingMessage }),
      }),
    });
    expect(t.kinds()).not.toContain("llm.error");
    await t.close();
  });

  it("forwards a client-message part as one llm.client_message packet, ordered against llm.delta", async () => {
    const payload = { card: "invoice", id: "inv_1" };
    const { reasoner } = scriptedReasoner([
      { type: "text-delta", text: "Here is your " },
      { type: "client-message", payload },
      { type: "text-delta", text: "invoice." },
      { type: "finish", reason: "stop", text: "Here is your invoice." },
    ]);
    const t = await openBridge(reasoner);
    t.complete("turn-cm", "Show me the invoice.");
    await t.seen("llm.done");

    expect(t.packets.filter(({ packet }) => packet.kind === "llm.client_message")).toEqual([
      {
        route: Route.Main,
        packet: expect.objectContaining({ kind: "llm.client_message", contextId: "turn-cm", payload }),
      },
    ]);
    expect(t.kinds().filter((kind) => kind === "llm.delta" || kind === "llm.client_message")).toEqual([
      "llm.delta",
      "llm.client_message",
      "llm.delta",
    ]);
    expect(t.kinds()).not.toContain("tts.text");
    await t.close();
  });

  it("delivers no client-message after the turn is aborted by barge-in", async () => {
    const t = await openBridge({
      stream: async function* (turn) {
        yield { type: "text-delta", text: "Here" };
        await aborted(turn.signal);
        yield { type: "client-message", payload: { card: "late" } };
      },
    });
    t.complete("turn-abort-cm", "hello");
    await t.seen("llm.delta");

    t.interrupt("turn-abort-cm");
    await pause(20);

    expect(t.kinds()).not.toContain("llm.client_message");
    await t.close();
  });

  it("accepts the truncated reply on token-limit finish (fails the turn, never the call)", async () => {
    const t = await openBridge(streamOf(textDelta("This answer is incomplete"), finish("length", "MAX_TOKENS")));
    t.complete("turn-1", "Hi");
    await t.seen("llm.done");
    await t.close();

    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.done", contextId: "turn-1", text: "This answer is incomplete" }),
    });
    expect(t.kinds()).not.toContain("llm.error");
    expect(t.packets.some(({ packet }) => packet.name === "llm.finish_length_truncated")).toBe(true);
  });

  it.each([
    [
      "fails the turn recoverably (not the call) on an unfinished tool-loop finish",
      streamOf(textDelta("partial"), finish("tool-calls")),
      { isRecoverable: true },
    ],
    ["emits llm.error when the stream ends without finish metadata", streamOf(textDelta("Hello.")), {}],
  ])("%s", async (_name, factory, fields) => {
    const t = await openBridge(factory);
    t.complete("turn-1", "Hi");
    await t.seen("llm.error");
    await t.close();

    expect(t.packets).toContainEqual({
      route: Route.Critical,
      packet: expect.objectContaining({ kind: "llm.error", contextId: "turn-1", ...fields }),
    });
    expect(t.kinds()).not.toContain("llm.done");
  });

  describe("a provider that refuses the request", () => {
    const refusal = (statusCode: number) =>
      Object.assign(new Error("credit_balance_exhausted: no credit remaining"), { statusCode });
    const failures: Array<[string, (cause: Error) => Reasoner]> = [
      ["yields an error part", (cause) => scriptedReasoner([{ type: "error", cause, recoverable: false }]).reasoner],
      ["throws while streaming", (cause) => fromStreamFactory(async function* () { throw cause; })],
      ["throws before streaming", (cause) => ({ stream: () => { throw cause; } })],
    ];
    const statuses = [
      [402, "resource_exhausted", false],
      [429, "rate_limit", true],
    ] as const;

    it.each(failures.flatMap(([how, open]) => statuses.map((status) => [how, open, ...status] as const)))(
      "emits llm.error when the reasoner %s (%s %i)",
      async (_how, open, statusCode, category, isRecoverable) => {
        const cause = refusal(statusCode);
        const t = await openBridge(open(cause));
        t.complete("turn-1", "Hi");
        await t.seen("llm.error");
        await t.close();

        expect(t.packets.filter(({ packet }) => packet.kind === "llm.error")).toEqual([
          {
            route: Route.Critical,
            packet: expect.objectContaining({ component: "llm", contextId: "turn-1", category, cause, isRecoverable }),
          },
        ]);
        expect(t.kinds()).not.toContain("llm.done");
      },
    );

    it("does not repeat a request the AI SDK has already retried", async () => {
      const lastError = refusal(429);
      const cause = new RetryError({ message: "Failed after 3 attempts", reason: "maxRetriesExceeded", errors: [lastError] });
      const { reasoner, turns } = scriptedReasoner([{ type: "error", cause, recoverable: true }]);
      const t = await openBridge(reasoner, {}, { retry_max_attempts: 3 });
      t.complete("turn-1", "Hi");
      await t.seen("llm.error");
      await t.close();

      expect(turns).toHaveLength(1);
      expect(t.of("llm.error")).toEqual([expect.objectContaining({ category: "rate_limit", isRecoverable: true })]);
    });
  });

  it("records a stage timing as a whole-millisecond metric without speaking it", async () => {
    const timing: ReasoningPart = { type: "stage-timing", stage: "retrieval", durationMs: 184.6 };
    const { reasoner } = scriptedReasoner([timing, ...replyParts("March 31.")]);
    const t = await openBridge(reasoner);
    t.complete("turn-1", "When is the deadline?");
    await t.seen("llm.done");
    await t.close();

    expect(t.metrics("reasoner.retrieval_ms")).toEqual([expect.objectContaining({ contextId: "turn-1", value: "185" })]);
    expect(t.of("llm.done")).toEqual([expect.objectContaining({ text: "March 31." })]);
  });

  it("clears per-turn state when a generation errors before commit", async () => {
    const t = await openBridge(async function* () {
      throw new Error("provider failed");
    });
    t.complete("turn-error-cleanup", "Hi");
    await t.seen("llm.error", "turn-error-cleanup");

    const internals = t.bridge as unknown as Record<string, Map<string, unknown>>;
    for (const state of [
      "spokenByContext",
      "turnUserText",
      "assistantMsgByContext",
      "wordTimestampsByContext",
      "playedOutMsByContext",
    ]) {
      expect(internals[state]!.has("turn-error-cleanup"), state).toBe(false);
    }
    await t.close();
  });
});

describe("ReasoningBridge durable session (G4/WBS-4)", () => {
  it("re-seeds context from the session store after a simulated eviction; no double-answer", async () => {
    const session = { sessionStore: sessionStore("s1"), sessionId: "s1" };
    const first = await openBridge(reply("Answer one."), session);
    first.complete("turn-1", "First question");
    await first.seen("llm.done");
    await first.close();

    const { reasoner, turns } = scriptedReasoner(replyParts("Answer two."));
    const second = await openBridge(reasoner, session);
    expect(second.kinds()).not.toContain("llm.done");
    second.complete("turn-2", "Second question");
    await second.seen("llm.done");
    await second.close();

    const firstExchange = [
      { role: "user", content: "First question" },
      { role: "assistant", content: "Answer one." },
    ];
    expect(turns[0]!.messages).toEqual(firstExchange);
    expect(session.sessionStore.load("s1")).toEqual([
      ...firstExchange,
      { role: "user", content: "Second question" },
      { role: "assistant", content: "Answer two." },
    ]);
  });

  it("persists the interrupted turn's history as the heard prefix", async () => {
    const store = sessionStore("s1");
    const t = await openBridge(reply("Full generated reply that was cut off."), { sessionStore: store, sessionId: "s1" });
    t.complete("turn-1", "Hi");
    await t.seen("llm.done");
    pushPacket(t.bus, "tts.text", "turn-1", { text: "Full generated" });
    await t.seen("tts.text");
    t.interrupt("turn-1");
    await t.seenMetric("llm.history_truncated_to_spoken");
    await t.close();

    expect(store.load("s1")).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Full generated" },
    ]);
  });
});

class FakeRunStore implements RunStore {
  private pointers = new Map<string, string>();
  saveCalls: Array<[string, string]> = [];
  discardCalls: string[] = [];

  save(contextId: string, runId: string): void {
    this.saveCalls.push([contextId, runId]);
    this.pointers.set(contextId, runId);
  }

  takePending(contextId: string): RunPointer | null {
    const runId = this.pointers.get(contextId);
    return runId ? { runId } : null;
  }

  discard(contextId: string): void {
    this.discardCalls.push(contextId);
    this.pointers.delete(contextId);
  }
}

describe("ReasoningBridge suspend/resume", () => {
  const SUSPENDED: ReasoningPart = { type: "suspended", runId: "r1", prompt: "Approve?", payload: { step: 1 } };

  async function openSuspending(options: ReasoningBridgeOptions = {}) {
    const { reasoner, turns } = scriptedReasoner([SUSPENDED], replyParts("Resumed."));
    return { ...(await openBridge(reasoner, options)), turns };
  }

  it("clean suspend → resume: saves pointer, resumes with userText, discards on finish", async () => {
    const runStore = new FakeRunStore();
    const t = await openSuspending({ runStore });
    t.complete("ctx", "first question");
    await t.seen("llm.done", "ctx");

    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.done", contextId: "ctx", text: "Approve?" }),
    });
    expect(t.packets).toContainEqual({
      route: Route.Background,
      packet: expect.objectContaining({
        kind: "reasoning.suspended",
        contextId: "ctx",
        runId: "r1",
        prompt: "Approve?",
        payload: { step: 1 },
      }),
    });
    expect(runStore.saveCalls).toEqual([["ctx", "r1"]]);

    t.complete("ctx", "yes");
    await waitFor(() => t.of("llm.done").length >= 2);

    expect(t.turns[1]?.resume).toEqual({ runId: "r1", data: "yes" });
    expect(runStore.discardCalls).toEqual(["ctx"]);
    await t.close();
  });

  it("suspend → barge-in → next turn restarts without resume", async () => {
    const runStore = new FakeRunStore();
    const t = await openSuspending({ runStore });
    t.complete("ctx", "first question");
    await t.seen("reasoning.suspended", "ctx");
    expect(runStore.saveCalls).toEqual([["ctx", "r1"]]);

    t.interrupt("ctx");
    await waitFor(() => runStore.discardCalls.includes("ctx"));

    t.complete("ctx", "corrected answer");
    await waitFor(() => t.turns.length >= 2);
    expect(t.turns[1]!.resume).toBeUndefined();
    await t.close();
  });

  it("barge-in discards a pending run pointer", async () => {
    const runStore = new FakeRunStore();
    runStore.save("ctx", "r1");
    const t = await openBridge(reply("ok."), { runStore });

    t.interrupt("ctx");
    await waitFor(() => runStore.discardCalls.includes("ctx"));
    expect(runStore.takePending("ctx")).toBeNull();
    await t.close();
  });

  it("without runStore, suspended still emits reasoning.suspended without persistence", async () => {
    const t = await openSuspending();
    t.complete("ctx", "question");
    await t.seen("reasoning.suspended", "ctx");

    expect(t.packets).toContainEqual({
      route: Route.Background,
      packet: expect.objectContaining({ kind: "reasoning.suspended", contextId: "ctx", runId: "r1" }),
    });
    await t.close();
  });

  it("throws when onResumeConflict is replay", () => {
    expect(() => new ReasoningBridge(fromStreamFactory(streamOf()), { onResumeConflict: "replay" })).toThrow(
      "onResumeConflict 'replay' not yet supported — use 'restart'",
    );
  });
});

describe("ReasoningBridge turn completion tagging", () => {
  async function openTagged(
    replies: ReadonlyArray<readonly string[]>,
    tagging: Partial<TurnCompletionTaggingOptions> = {},
    options: Partial<ReasoningBridgeOptions> = {},
  ) {
    const { reasoner, turns } = scriptedReasoner(...replies.map((chunks) => replyParts(...chunks)));
    const t = await openBridge(reasoner, {
      ...options,
      turnCompletionTagging: { enabled: true, shortWaitMs: 40, longWaitMs: 120, ...tagging },
    });
    return {
      ...t,
      turns,
      spoken: (contextId?: string) =>
        t
          .of("llm.delta", contextId)
          .map((packet) => packet.text)
          .join(""),
      metricValues: (name: string) => t.metrics(name).map((packet) => packet.value),
      done: () => t.of("llm.done"),
      held: (count: number) => waitFor(() => t.metrics("turn.held_by_llm").length === count),
      answered: (count: number) => waitFor(() => t.of("llm.done").length === count),
    };
  }

  it("strips the complete marker from speech, llm.done and history", async () => {
    const t = await openTagged([["✓", " The fee", " is ten."], ["✓ Bye."]]);
    t.complete("t1", "What is the fee?");
    await t.answered(1);
    t.complete("t2", "Thanks.");
    await t.answered(2);

    expect(t.spoken("t1")).toBe("The fee is ten.");
    expect(t.done()[0]).toMatchObject({ contextId: "t1", text: "The fee is ten." });
    expect(t.metricValues("turn.held_by_llm")).toEqual([]);
    expect(t.turns[0]!.messages[0]).toEqual({ role: "system", content: TURN_COMPLETION_PROMPT_MIXIN });
    expect(t.turns[1]!.messages).toContainEqual(
      expect.objectContaining({ role: "assistant", content: "The fee is ten." }),
    );
    await t.close();
  });

  it("speaks an unmarked reply unchanged", async () => {
    const t = await openTagged([["Ten", " dollars."]]);
    t.complete("t1", "Fee?");
    await t.answered(1);
    expect(t.spoken()).toBe("Ten dollars.");
    await t.close();
  });

  it("leaves the prompt alone when the mixin is off, and the reply alone when tagging is off", async () => {
    const noMixin = await openTagged([["✓ Hi."]], { injectPromptMixin: false });
    noMixin.complete("t1", "Hello");
    await noMixin.answered(1);
    expect(JSON.stringify(noMixin.turns[0]!.messages)).not.toContain("◐");
    expect(noMixin.spoken()).toBe("Hi.");
    await noMixin.close();

    const off = await openTagged([["✓ Hi."]], { enabled: false });
    off.complete("t1", "Hello");
    await off.answered(1);
    expect(off.spoken()).toBe("✓ Hi.");
    await off.close();
  });

  it.each([
    ["○", "short"],
    ["◐", "long"],
  ])("holds the turn on %s and answers the merged follow-up once", async (marker, value) => {
    const t = await openTagged([[marker, " never spoken"], ["✓ Five days."]], { shortWaitMs: 400, longWaitMs: 400 });
    t.complete("t1", "I would like to");
    await t.held(1);
    await pause(20);
    expect(t.metricValues("turn.held_by_llm")).toEqual([value]);
    expect(t.turns[0]!.signal.aborted).toBe(true);
    expect(t.spoken()).toBe("");
    expect(t.done()).toEqual([]);

    t.complete("t2", "book a room");
    await t.answered(1);
    expect(t.turns[1]!.userText).toBe("I would like to book a room");
    expect(t.turns[1]!.messages.filter((message) => message.role === "user")).toEqual([]);
    expect(t.spoken()).toBe("Five days.");

    await pause(450);
    expect(t.turns).toHaveLength(2);
    expect(t.metricValues("turn.hold_expired")).toEqual([]);
    await t.close();
  });

  it("accumulates across consecutive holds", async () => {
    const t = await openTagged([["○"], ["○"], ["✓ Sure."]], { shortWaitMs: 400 });
    t.complete("t1", "Can you");
    await t.held(1);
    t.complete("t2", "please book");
    await t.held(2);
    t.complete("t3", "a room?");
    await t.answered(1);
    expect(t.turns[2]!.userText).toBe("Can you please book a room?");
    await t.close();
  });

  it("answers the held text untagged when the user stays silent", async () => {
    const t = await openTagged([["○"], ["Shall I continue?"]]);
    t.complete("t1", "I was thinking");
    await t.answered(1);
    expect(t.metricValues("turn.hold_expired")).toHaveLength(1);
    expect(t.turns).toHaveLength(2);
    expect(t.turns[1]!.userText).toBe("I was thinking");
    expect(JSON.stringify(t.turns[1]!.messages)).not.toContain("◐");
    expect(t.done()[0]).toMatchObject({ contextId: "t1", text: "Shall I continue?" });
    await t.close();
  });

  it("waits out the hold again while the user is still speaking", async () => {
    const t = await openTagged([["○"], ["Yes?"]], { shortWaitMs: 150 });
    t.complete("t1", "So");
    await t.held(1);
    await pause(100);
    pushPacket(t.bus, "vad.speech_started", "t2", { confidence: 1 });
    await pause(100);
    expect(t.turns).toHaveLength(1);
    await t.answered(1);
    await t.close();
  });

  it("drops the hold on interrupt.llm and on close", async () => {
    const interrupted = await openTagged([["○"]]);
    interrupted.complete("t1", "I was");
    await interrupted.held(1);
    interrupted.interrupt("t1");
    await pause(100);
    expect(interrupted.turns).toHaveLength(1);
    await interrupted.close();

    const closed = await openTagged([["○"]]);
    closed.complete("t1", "I was");
    await closed.held(1);
    await closed.bridge.close();
    await pause(100);
    expect(closed.turns).toHaveLength(1);
    await closed.close();
  });

  it("does not hold on a speculative draft; the committed turn decides", async () => {
    const t = await openTagged([["○"], ["✓ Ten dollars."]], {}, { speculative: true });
    t.interim("t1", "what is the");
    await waitFor(() => t.turns[0]?.signal.aborted === true);
    expect(t.metricValues("turn.held_by_llm")).toEqual([]);
    t.complete("t1", "what is the");
    await t.answered(1);
    expect(t.spoken()).toBe("Ten dollars.");
    expect(t.turns).toHaveLength(2);
    await t.close();
  });
});

describe("ReasoningBridge speculative generation", () => {
  it("buffers a draft on eos.interim and flushes it on a matching eos.turn_complete (one generation)", async () => {
    const answer = "The fee is ten dollars.";
    const { reasoner, turns } = scriptedReasoner(replyParts(answer));
    const t = await openBridge(reasoner, { speculative: true });

    t.interim("turn-1", "what are the lab fees");
    await pause(50);
    expect(t.kinds()).not.toContain("llm.delta");
    expect(t.kinds()).not.toContain("llm.done");
    expect(t.kinds()).not.toContain("delegate.query");

    t.complete("turn-1", "what are the lab fees");
    await t.seen("llm.done");
    await t.close();

    expect(turns).toHaveLength(1);
    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.delta", contextId: "turn-1", text: answer }),
    });
    expect(t.packets).toContainEqual({
      route: Route.Background,
      packet: expect.objectContaining({ kind: "delegate.result", contextId: "turn-1", answer }),
    });
  });

  it("discards the draft on eos.retracted — nothing is ever pushed for it", async () => {
    const { reasoner, turns } = scriptedReasoner(replyParts("Draft answer."));
    const t = await openBridge(reasoner, { speculative: true });

    t.interim("turn-1", "book a");
    await pause(30);
    pushPacket(t.bus, "eos.retracted", "turn-1");
    await pause(30);
    t.complete("turn-1", "book a room for tomorrow");
    await t.seen("llm.done");
    await t.close();

    expect(turns).toHaveLength(2);
    expect(t.of("llm.delta")).toHaveLength(1);
  });

  it("regenerates when the confirmed transcript differs from the draft's", async () => {
    const seenTexts: string[] = [];
    const t = await openBridge(
      async function* ({ userText }) {
        seenTexts.push(userText);
        yield textDelta(`Answer to: ${userText}`);
        yield finish("stop");
      },
      { speculative: true },
    );

    t.interim("turn-1", "what are the");
    await pause(30);
    t.complete("turn-1", "what are the lab fees");
    await t.seen("llm.done");
    await t.close();

    expect(seenTexts).toEqual(["what are the", "what are the lab fees"]);
    expect(t.packets).toContainEqual({
      route: Route.Main,
      packet: expect.objectContaining({ kind: "llm.done", text: "Answer to: what are the lab fees" }),
    });
    expect(t.of("llm.delta")).toHaveLength(1);
  });

  it("ignores eos.interim when speculative mode is off (default)", async () => {
    const { reasoner, turns } = scriptedReasoner(replyParts("Hello."));
    const t = await openBridge(reasoner);
    t.interim("turn-1", "hi");
    await pause(30);
    await t.close();

    expect(turns).toHaveLength(0);
    expect(t.kinds().filter((kind) => kind.startsWith("llm."))).toHaveLength(0);
  });

  it("emits speculative draft lifecycle metrics for promotion and discard", async () => {
    const t = await openBridge(reply("Draft."), { speculative: true });
    t.interim("turn-spec-metrics", "hello");
    await t.seenMetric("speculative.draft_started");
    t.interim("turn-spec-metrics", "hello there");
    await t.seenMetric("speculative.draft_discarded");
    t.complete("turn-spec-metrics", "hello there");
    await t.seenMetric("speculative.draft_promoted");

    const names = t.of("metric.conversation").map((packet) => packet.name);
    expect(names.filter((name) => name?.startsWith("speculative."))).toEqual([
      "speculative.draft_started",
      "speculative.draft_discarded",
      "speculative.draft_started",
      "speculative.draft_promoted",
    ]);
    await t.close();
  });
});

describe("ReasoningBridge multi-final history", () => {
  async function recordedUserText(
    options: ReasoningBridgeOptions,
    speak: (t: Awaited<ReturnType<typeof openBridge>>, stt: (text: string, offsetMs?: number) => void) => Promise<void>,
  ) {
    const store = sessionStore("s1");
    const t = await openBridge(reply("Got it."), { ...options, sessionStore: store, sessionId: "s1" });
    await speak(t, (text, offsetMs = 0) =>
      pushPacket(t.bus, "stt.result", "turn", { text, confidence: 0.95 }, Date.now() + offsetMs),
    );
    await waitFor(() => store.load("s1").some((message) => message.role === "assistant"));
    await t.close();
    return store.load("s1").find((message) => message.role === "user")?.content;
  }

  it("does not lose a late final from history when a speculative draft is in flight", async () => {
    const content = await recordedUserText({ speculative: true }, async (t, stt) => {
      stt("does biology 101 have a lab fee");
      t.interim("turn", "does biology 101 have a lab fee");
      await pause(50);
      stt("and when does it post", 1);
      t.complete("turn", "does biology 101 have a lab fee");
    });
    expect(content).toContain("lab fee");
    expect(content).toContain("when does it post");
  });

  it("records accumulated user text across multiple STT finals in history", async () => {
    const content = await recordedUserText({}, async (t, stt) => {
      stt("Does Biology 101 have a separate lab fee");
      stt("because that changes how I plan my payment.", 1);
      t.complete("turn", "because that changes how I plan my payment.");
    });
    expect(content).toContain("lab fee");
    expect(content).toContain("payment");
  });
});

describe("ReasoningBridge.prewarm", () => {
  const { reasoner: silent } = scriptedReasoner(replyParts());

  it("forwards session context to reasoner.prewarm", async () => {
    const seen: ReasonerPrewarmContext[] = [];
    const reasoner: Reasoner = {
      ...silent,
      async prewarm(ctx) {
        seen.push(ctx);
      },
    };
    const store = sessionStore("session-1", [BASE_POLICY]);
    const t = await openBridge(reasoner, { sessionStore: store, sessionId: "session-1" });
    await t.bridge.prewarm();
    expect(seen).toEqual([{ sessionId: "session-1", systemPrompt: "Base policy.", seedMessages: [BASE_POLICY] }]);
    await t.close();
  });

  it("times out a hanging reasoner prewarm", async () => {
    const t = await openBridge({ ...silent, prewarm: () => new Promise(() => {}) }, {}, { prewarm_timeout_ms: 50 });
    const started = Date.now();
    await expect(t.bridge.prewarm()).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(500);
    await t.close();
  });

  it("skips when reasoner has no prewarm", async () => {
    const t = await openBridge(silent);
    await expect(t.bridge.prewarm()).resolves.toBeUndefined();
    await t.close();
  });
});
