import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BackgroundThinker,
  Route,
  VoiceAgentSession,
  type BackgroundThinkerOptions,
  type BackgroundThinkerResult,
  type PipelineBus,
  type Reasoner,
  type ReasoningPart,
  type VoicePlugin,
} from "./index.js";
import { collectPackets, pushPacket } from "./testing.js";

const SAMPLE_RATE = 16_000;
const settle = (ms = 15) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const audioOf = (durationMs: number) => new Uint8Array((SAMPLE_RATE / 1000) * durationMs * 2);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

function slowThinker() {
  const signals = new Map<string, AbortSignal>();
  const settlers = new Map<string, (parts: ReasoningPart[] | Error) => void>();
  const reasoner: Reasoner = {
    async *stream({ userText, signal }) {
      signals.set(userText, signal);
      const outcome = await new Promise<ReasoningPart[] | Error>((resolve) => settlers.set(userText, resolve));
      if (outcome instanceof Error) throw outcome;
      yield* outcome;
    },
  };
  const answer = (userText: string, text: string, ...before: ReasoningPart[]) =>
    settlers.get(userText)!([...before, { type: "text-delta", text }, { type: "finish", reason: "stop", text }]);
  const fail = (userText: string, cause: Error) => settlers.get(userText)!(cause);
  return { reasoner, signals, answer, fail };
}

class TalkerPlugin implements VoicePlugin {
  async initialize(bus: PipelineBus): Promise<void> {
    bus.on("user.input", ({ contextId, text }) => {
      const reply = `Answer to ${text}.`;
      pushPacket(bus, "llm.delta", contextId, { text: reply });
      pushPacket(bus, "llm.done", contextId, { text: reply });
    });
  }
  async close(): Promise<void> {}
}

class TtsPlugin implements VoicePlugin {
  readonly spoken: Array<{ contextId: string; text: string }> = [];
  private bus: PipelineBus | null = null;
  async initialize(bus: PipelineBus): Promise<void> {
    this.bus = bus;
    bus.on("tts.text", ({ contextId, text }) => {
      this.spoken.push({ contextId, text });
      this.audio(contextId, 10);
    });
  }
  audio(contextId: string, durationMs: number): void {
    pushPacket(this.bus!, "tts.audio", contextId, { audio: audioOf(durationMs), sampleRateHz: SAMPLE_RATE });
  }
  end(contextId: string): void {
    pushPacket(this.bus!, "tts.end", contextId);
  }
  async close(): Promise<void> {}
}

async function openCall(options: Omit<BackgroundThinkerOptions, "thinker"> = {}) {
  const session = new VoiceAgentSession({ plugins: {}, endpointingOwner: "timer" });
  const tts = new TtsPlugin();
  session.registerPlugin("bridge", new TalkerPlugin());
  session.registerPlugin("tts", tts);
  const { bus } = session;
  const injected = collectPackets(bus, "inject.message");
  const interrupted = collectPackets(bus, "interrupt.tts");
  const errors = collectPackets(bus, "llm.error");
  const model = slowThinker();
  const thinker = new BackgroundThinker({ thinker: model.reasoner, ...options });
  thinker.attach(bus);
  await session.start();
  cleanups.push(async () => {
    thinker.dispose();
    await session.close();
  });
  return {
    session,
    bus,
    tts,
    thinker,
    ...model,
    errors,
    interrupted: () => interrupted.map(({ contextId }) => contextId),
    injected: () => injected.map(({ text }) => text),
    async ask(contextId: string, text: string) {
      pushPacket(bus, "eos.turn_complete", contextId, { text, transcripts: [] });
      await settle();
    },
    async finishSpeech(contextId: string) {
      tts.end(contextId);
      await settle(30);
    },
    submit: (userText: string, fields: { taskId?: string; scheduling?: "WHEN_IDLE" | "INTERRUPT" } = {}) =>
      thinker.submit({ contextId: "turn-1", userText, messages: [], ...fields }),
    bargeIn: async (contextId: string) => {
      bus.push(Route.Critical, { kind: "interrupt.detected", contextId, timestampMs: Date.now(), source: "vad" } as const);
      await settle();
    },
  };
}

describe("BackgroundThinker", () => {
  it("lets the Talker answer turn 2 while turn 1 is still being worked on, then speaks the result", async () => {
    const results: BackgroundThinkerResult[] = [];
    const call = await openCall({ onResult: (result) => results.push(result) });
    await call.ask("turn-1", "the refund");
    call.submit("research the refund", { taskId: "refund" });
    await call.finishSpeech("turn-1");

    await call.ask("turn-2", "opening hours");
    expect(call.tts.spoken).toContainEqual({ contextId: "turn-2", text: "Answer to opening hours." });

    call.answer("research the refund", "Your refund was approved.");
    await settle(40);
    expect(call.injected()).toEqual([]);

    await call.finishSpeech("turn-2");
    expect(call.injected()).toEqual(["Your refund was approved."]);
    expect(call.tts.spoken.at(-1)).toEqual({ contextId: "turn-1:refund", text: "Your refund was approved." });
    expect(call.interrupted()).toEqual([]);
    expect(results).toEqual([
      expect.objectContaining({ taskId: "refund", contextId: "turn-1", deliveryContextId: "turn-1:refund" }),
    ]);
  });

  it("waits for audio that is still playing after synthesis has ended", async () => {
    const call = await openCall();
    await call.ask("turn-1", "a story");
    call.tts.audio("turn-1", 150);
    call.submit("research");
    call.answer("research", "Here it is.");
    await call.finishSpeech("turn-1");
    expect(call.injected()).toEqual([]);
    await vi.waitFor(() => expect(call.injected()).toEqual(["Here it is."]));
  });

  it("trusts a client that reports when playout is complete", async () => {
    const call = await openCall();
    await call.ask("turn-1", "a story");
    pushPacket(call.bus, "tts.playout_progress", "turn-1", { playedOutMs: 5, complete: false });
    call.submit("research");
    call.answer("research", "Here it is.");
    await call.finishSpeech("turn-1");
    expect(call.injected()).toEqual([]);
    pushPacket(call.bus, "tts.playout_progress", "turn-1", { playedOutMs: 10, complete: true });
    await settle();
    expect(call.injected()).toEqual(["Here it is."]);
  });

  it("does not speak between two parts of a reply when the first was already played", async () => {
    const call = await openCall();
    await call.ask("turn-1", "a story");
    call.tts.audio("turn-1", 10);
    call.submit("research");
    call.answer("research", "Here it is.");
    await settle();
    pushPacket(call.bus, "tts.playout_progress", "turn-1", { playedOutMs: 10, complete: true });
    await settle(30);
    expect(call.injected()).toEqual([]);

    call.tts.audio("turn-1", 10);
    await call.finishSpeech("turn-1");
    pushPacket(call.bus, "tts.playout_progress", "turn-1", { playedOutMs: 20, complete: true });
    await settle();
    expect(call.injected()).toEqual(["Here it is."]);
  });

  it("holds a result while the caller is talking", async () => {
    const call = await openCall();
    pushPacket(call.bus, "vad.speech_started", "turn-1", { confidence: 1 });
    await settle();
    call.submit("research");
    call.answer("research", "Here it is.");
    await settle(30);
    expect(call.injected()).toEqual([]);

    await call.ask("turn-1", "one more thing");
    expect(call.injected()).toEqual([]);
    await call.finishSpeech("turn-1");
    expect(call.injected()).toEqual(["Here it is."]);
  });

  it("keeps holding it through a long explanation without a pause", async () => {
    const call = await openCall();
    call.submit("research");
    await settle();
    vi.useFakeTimers();
    cleanups.unshift(async () => {
      vi.useRealTimers();
    });
    pushPacket(call.bus, "vad.speech_started", "turn-1", { confidence: 1 });
    await vi.advanceTimersByTimeAsync(100);
    call.answer("research", "Here it is.");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(call.injected()).toEqual([]);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(call.injected()).toEqual(["Here it is."]);
  });

  it("delivers at once when the call is idle, and one result at a time", async () => {
    const call = await openCall();
    const [first, second] = [call.submit("a"), call.submit("b")];
    expect(first).not.toBe(second);
    call.answer("a", "First.");
    call.answer("b", "Second.");
    await settle();
    expect(call.injected()).toEqual(["First."]);
    await call.finishSpeech(`turn-1:${first}`);
    expect(call.injected()).toEqual(["First.", "Second."]);
  });

  it("puts a delivered answer in the transcript the Talker reads on the next turn", async () => {
    const call = await openCall();
    const taskId = call.submit("research");
    call.answer("research", "Your refund was approved.");
    await settle();
    await call.finishSpeech(`turn-1:${taskId}`);
    expect(call.session.committedTranscript()).toContainEqual(
      expect.objectContaining({ role: "assistant", text: "Your refund was approved." }),
    );
  });

  it("INTERRUPT cuts the current speech and speaks immediately, ahead of queued results", async () => {
    const call = await openCall({ cancelOnBargeIn: true });
    await call.ask("turn-1", "a story");
    call.submit("routine");
    call.submit("urgent", { scheduling: "INTERRUPT" });
    call.answer("routine", "Routine news.");
    await settle();
    expect(call.injected()).toEqual([]);

    call.answer("urgent", "Your flight was cancelled.");
    await settle();
    expect(call.interrupted()).toEqual(["turn-1"]);
    expect(call.injected()).toEqual(["Your flight was cancelled."]);
    expect(call.tts.spoken.at(-1)!.text).toBe("Your flight was cancelled.");

    await call.finishSpeech(call.tts.spoken.at(-1)!.contextId);
    expect(call.injected()).toEqual(["Your flight was cancelled.", "Routine news."]);
  });

  it("cancel aborts one task and leaves the others running", async () => {
    const call = await openCall();
    call.submit("a", { taskId: "a" });
    call.submit("b", { taskId: "b" });
    expect(call.thinker.cancel("a")).toBe(true);
    expect(call.thinker.cancel("a")).toBe(false);
    expect(call.thinker.cancel("missing")).toBe(false);
    expect(call.signals.get("a")!.aborted).toBe(true);
    call.answer("a", "First.");
    call.answer("b", "Second.");
    await settle();
    expect(call.injected()).toEqual(["Second."]);
  });

  it("cancel withdraws a finished result that is still waiting for silence", async () => {
    const call = await openCall();
    await call.ask("turn-1", "a story");
    call.submit("research", { taskId: "research" });
    call.answer("research", "Here it is.");
    await settle();
    expect(call.thinker.cancel("research")).toBe(true);
    await call.finishSpeech("turn-1");
    expect(call.injected()).toEqual([]);
  });

  it.each([
    [true, []],
    [false, ["Here it is."]],
  ])("with cancelOnBargeIn %s, a barge-in leaves %j to deliver", async (cancelOnBargeIn, expected) => {
    const call = await openCall({ cancelOnBargeIn });
    await call.ask("turn-1", "a story");
    call.submit("research");
    await call.bargeIn("turn-1");
    expect(call.signals.get("research")!.aborted).toBe(cancelOnBargeIn);
    call.answer("research", "Here it is.");
    await settle(30);
    expect(call.injected()).toEqual(expected);
    expect(call.errors).toEqual([]);
  });

  it("dispose aborts everything, delivers nothing more and refuses new work", async () => {
    const call = await openCall();
    await call.ask("turn-1", "a story");
    call.submit("running");
    call.submit("queued");
    call.answer("queued", "Queued.");
    await settle();
    call.thinker.dispose();
    expect(call.signals.get("running")!.aborted).toBe(true);
    call.answer("running", "Late.");
    await call.finishSpeech("turn-1");
    expect(call.injected()).toEqual([]);
    expect(call.errors).toEqual([]);
    expect(() => call.submit("more")).toThrow();
    expect(() => call.thinker.attach(call.bus)).toThrow();
  });

  it("reports a failed task to the client without ending the call", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const call = await openCall();
    const clientErrors: string[] = [];
    call.session.on("error", ({ message }) => clientErrors.push(message));
    const cause = Object.assign(new Error("credit_balance_exhausted"), { statusCode: 402 });
    call.submit("research", { taskId: "research" });
    call.fail("research", cause);
    await settle();
    expect(call.errors).toEqual([
      expect.objectContaining({ contextId: "turn-1:research", category: "resource_exhausted", cause, isRecoverable: true }),
    ]);
    expect(clientErrors).toEqual(["credit_balance_exhausted"]);
    expect(logged).toHaveBeenCalledTimes(1);
    await call.ask("turn-2", "are you there");
    expect(call.tts.spoken.at(-1)!.text).toBe("Answer to are you there.");
  });

  it.each<[string, ReasoningPart[]]>([
    ["ends without finishing", [{ type: "text-delta", text: "Half" }]],
    ["finishes without an answer", [{ type: "finish", reason: "stop", text: "" }]],
    ["waits for an approval", [{ type: "suspended", runId: "r1", payload: {} }]],
  ])("reports a Thinker that %s", async (_case, parts) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const session = new VoiceAgentSession({ plugins: {} });
    const errors = collectPackets(session.bus, "llm.error");
    const injected = collectPackets(session.bus, "inject.message");
    const thinker = new BackgroundThinker({
      thinker: {
        async *stream() {
          yield* parts;
        },
      },
    });
    thinker.attach(session.bus);
    await session.start();
    cleanups.push(() => session.close());
    thinker.submit({ contextId: "turn-1", userText: "research", messages: [] });
    await settle();
    expect(errors).toHaveLength(1);
    expect(injected).toEqual([]);
  });

  it("hands back the evidence behind an answer and records its usage", async () => {
    const results: BackgroundThinkerResult[] = [];
    const call = await openCall({ onResult: (result) => results.push(result) });
    const usage = collectPackets(call.bus, "usage.recorded");
    const evidence = [
      { type: "stage-timing", stage: "retrieval", durationMs: 90 },
      { type: "tool-call", toolId: "t1", toolName: "lookup", args: { id: 1 } },
      { type: "tool-result", toolId: "t1", toolName: "lookup", result: "approved" },
      { type: "text-delta", text: "Approved." },
      { type: "finish", reason: "stop", text: "Approved.", usage: { model: "thinker", inputTokens: 9 } },
    ] as const satisfies ReasoningPart[];
    const thinker = new BackgroundThinker({
      thinker: {
        async *stream() {
          yield* evidence;
        },
      },
      onResult: (result) => results.push(result),
    });
    thinker.attach(call.bus);
    cleanups.push(async () => thinker.dispose());
    thinker.submit({ contextId: "turn-1", userText: "research", messages: [] });
    await settle();
    expect(results).toEqual([
      expect.objectContaining({
        text: "Approved.",
        stageTimings: [evidence[0]],
        toolCalls: [evidence[1]],
        toolResults: [evidence[2]],
      }),
    ]);
    expect(usage).toEqual([expect.objectContaining({ stage: "llm", model: "thinker", inputTokens: 9 })]);
  });

  it("rejects a task id that is still in use and work submitted before attach", async () => {
    const call = await openCall();
    call.submit("a", { taskId: "same" });
    expect(() => call.submit("b", { taskId: "same" })).toThrow(/same/);
    const detached = new BackgroundThinker({ thinker: slowThinker().reasoner });
    expect(() => detached.submit({ contextId: "t", userText: "a", messages: [] })).toThrow(/attach/);
  });
});
