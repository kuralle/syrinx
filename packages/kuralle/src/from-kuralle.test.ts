import { describe, expect, it } from "vitest";
import type { ReasonerTurn, ReasoningPart } from "@kuralle-syrinx/core";
import {
  buildKuralleTurnRunOptions,
  fromKuralleRuntime,
  reconcileSpokenPrefix,
  rewriteLastAssistant,
  type KuralleMessageLike,
  type KuralleRunOptions,
  type KuralleRuntimeLike,
  type KuralleSessionStoreLike,
  type KuralleStoredSession,
  type KuralleStreamPart,
} from "./from-kuralle.js";

const SESSION_ID = "sess-1";
const DONE: KuralleStreamPart = { type: "done" };

const event = (type: string, payload: Record<string, unknown>): KuralleStreamPart => ({ type, payload });
const flatEvent = (fields: { type: string } & Record<string, unknown>): KuralleStreamPart => fields;
const textDelta = (delta: string): KuralleStreamPart => event("text-delta", { delta });

const baseTurn = (): ReasonerTurn => ({
  userText: "Hi",
  messages: [{ role: "system", content: "test" }],
  signal: new AbortController().signal,
});

async function run(
  events: KuralleStreamPart[],
  turn: Partial<ReasonerTurn> = {},
  runtime: Partial<KuralleRuntimeLike> = {},
) {
  let runOpts: KuralleRunOptions | undefined;
  const reasoner = fromKuralleRuntime(
    {
      run(opts) {
        runOpts = opts;
        return {
          events: (async function* () {
            yield* events;
          })(),
        };
      },
      ...runtime,
    },
    { sessionId: SESSION_ID },
  );
  const parts: ReasoningPart[] = [];
  for await (const part of reasoner.stream({ ...baseTurn(), ...turn })) parts.push(part);
  return { parts, runOpts };
}

const partsFrom = async (...events: KuralleStreamPart[]) => (await run(events)).parts;

function storedSession(messages: KuralleMessageLike[], runState?: { activeFlow?: string }) {
  const session: KuralleStoredSession = { id: SESSION_ID, messages };
  if (runState) session.durableRuns = { [SESSION_ID]: { runState: { ...runState, messages }, steps: [] } };
  let saved = structuredClone(session);
  const store: KuralleSessionStoreLike = {
    get: async (id) => (id === SESSION_ID ? structuredClone(saved) : null),
    save: async (next) => {
      saved = structuredClone(next);
    },
  };
  const runtime: KuralleRuntimeLike = {
    run: () => ({ events: (async function* () {})() }),
    getSession: (id) => store.get(id),
    getSessionStore: () => store,
  };
  return {
    runtime,
    messages: () => saved.messages,
    runMessages: () =>
      (saved.durableRuns as Record<string, { runState: { messages: KuralleMessageLike[] } }>)[SESSION_ID]!.runState
        .messages,
  };
}

describe("fromKuralleRuntime G4 resume-by-seed (historyDelta)", () => {
  const priorExchange = [
    { role: "user", content: "First question" },
    { role: "assistant", content: "First answer" },
  ] as const;

  it.each([
    ["seeds prior turn.messages into an EMPTY kuralle session (fresh isolate resume)", null, priorExchange],
    [
      "does NOT seed into a non-empty session (no double-applied history, R6)",
      { id: SESSION_ID, messages: [{ role: "user", content: "already there" }] },
      undefined,
    ],
  ])("%s", async (_name, session, historyDelta) => {
    const { runOpts } = await run(
      [textDelta("ok"), DONE],
      { userText: "Second question", messages: [{ role: "system", content: "sys" }, ...priorExchange] },
      { getSession: async () => session },
    );
    expect(runOpts?.input).toBe("Second question");
    expect(runOpts?.historyDelta).toEqual(historyDelta);
  });
});

describe("fromKuralleRuntime", () => {
  it("maps happy path: text deltas and done to finish:stop", async () => {
    expect(await partsFrom(textDelta("Hi"), textDelta(" there"), event("done", { sessionId: SESSION_ID }))).toEqual([
      { type: "text-delta", text: "Hi" },
      { type: "text-delta", text: " there" },
      { type: "finish", reason: "stop", text: "Hi there" },
    ]);
  });

  it("maps tool parts with toolId from toolCallId, and speaks a per-tool interim before the tool result", async () => {
    const parts = await partsFrom(
      event("tool-call", { toolCallId: "tc-1", toolName: "lookup", args: { id: "123" } }),
      textDelta("Let me pull up your registration record."),
      event("tool-result", { toolCallId: "tc-1", toolName: "lookup", result: { found: true } }),
      DONE,
    );
    expect(parts).toEqual([
      { type: "tool-call", toolId: "tc-1", toolName: "lookup", args: { id: "123" } },
      { type: "text-delta", text: "Let me pull up your registration record." },
      { type: "tool-result", toolId: "tc-1", toolName: "lookup", result: JSON.stringify({ found: true }) },
      { type: "finish", reason: "stop", text: "Let me pull up your registration record." },
    ]);
  });

  it.each<[string, KuralleStreamPart[], ReasoningPart[], string]>([
    ["an error event", [event("error", { error: "boom" }), DONE], [], "boom"],
    ["an error event without done", [event("error", { error: "boom" })], [], "boom"],
    [
      "an error event after the last words",
      [textDelta("partial"), event("error", { error: "boom" }), DONE],
      [{ type: "text-delta", text: "partial" }],
      "boom",
    ],
    [
      "stream ending without done",
      [textDelta("partial")],
      [{ type: "text-delta", text: "partial" }],
      "Kuralle stream ended without a done part",
    ],
  ])("maps %s to terminal error", async (_name, events, before, message) => {
    const parts = await partsFrom(...events);
    expect(parts.slice(0, -1)).toEqual(before);
    expect(parts.at(-1)).toMatchObject({ type: "error", recoverable: false, cause: { message } });
  });

  it("maps safety-blocked to a terminal blocked part without the missing-done error", async () => {
    const userFacingMessage = "I cannot help with that request.";
    expect(await partsFrom(event("safety-blocked", { userFacingMessage }))).toEqual([
      { type: "blocked", userFacingMessage, payload: { type: "safety-blocked", userFacingMessage } },
    ]);
  });

  it("preserves orchestration parts as opaque control parts", async () => {
    const handoff = { targetAgent: "billing", reason: "account question" };
    const outcome = { outcome: { taskSuccess: true, satisfaction: false } };
    expect(await partsFrom(event("handoff", handoff), event("conversation-outcome", outcome), DONE)).toEqual([
      { type: "control", name: "handoff", payload: { type: "handoff", ...handoff } },
      { type: "control", name: "conversation-outcome", payload: { type: "conversation-outcome", ...outcome } },
      { type: "finish", reason: "stop", text: "" },
    ]);
  });

  it("reads the flat event fields of Kuralle releases before the payload envelope", async () => {
    const parts = await partsFrom(
      flatEvent({ type: "tool-call", toolCallId: "tc-1", toolName: "lookup", args: { id: "123" } }),
      flatEvent({ type: "tool-result", toolCallId: "tc-1", toolName: "lookup", result: "found" }),
      flatEvent({ type: "text-delta", delta: "Found it." }),
      flatEvent({ type: "done", sessionId: SESSION_ID }),
    );
    expect(parts).toEqual([
      { type: "tool-call", toolId: "tc-1", toolName: "lookup", args: { id: "123" } },
      { type: "tool-result", toolId: "tc-1", toolName: "lookup", result: "found" },
      { type: "text-delta", text: "Found it." },
      { type: "finish", reason: "stop", text: "Found it." },
    ]);
  });

  it("reports only the settled result of a tool that streams preliminary results", async () => {
    const result = (value: string, preliminary?: boolean) =>
      event("tool-result", { toolCallId: "tc-1", toolName: "lookup", result: value, ...(preliminary ? { preliminary } : {}) });
    const parts = await partsFrom(result("searching", true), result("found"), DONE);
    expect(parts.filter((part) => part.type === "tool-result")).toEqual([
      { type: "tool-result", toolId: "tc-1", toolName: "lookup", result: "found" },
    ]);
  });

  it("reports knowledge retrieval as a stage timing beside the original event", async () => {
    const search = { query: "deadline", latencyMs: 184.6 };
    expect(await partsFrom(event("knowledge-search", search), DONE)).toEqual([
      { type: "stage-timing", stage: "retrieval", durationMs: 184.6 },
      { type: "control", name: "knowledge-search", payload: { type: "knowledge-search", ...search } },
      { type: "finish", reason: "stop", text: "" },
    ]);
  });

  describe("a provider that refuses the request", () => {
    const refusal = (statusCode: number) =>
      Object.assign(new Error("credit_balance_exhausted: no credit remaining"), { statusCode });
    const failing = (cause: Error, ...events: KuralleStreamPart[]): Partial<KuralleRuntimeLike> => ({
      run: () => {
        const settled = Promise.reject(cause);
        settled.catch(() => undefined);
        return {
          events: (async function* () {
            yield* events;
          })(),
          then: settled.then.bind(settled),
        };
      },
    });

    it.each([
      [402, false],
      [429, true],
    ])("surfaces a %i that the runtime reports only by rejecting the turn", async (statusCode, recoverable) => {
      const cause = refusal(statusCode);
      const { parts } = await run([], {}, failing(cause, DONE));
      expect(parts).toEqual([{ type: "error", cause, recoverable }]);
    });

    it("prefers the provider error over the text of the runtime's error event", async () => {
      const cause = refusal(429);
      const { parts } = await run([], {}, failing(cause, event("error", { error: "Model stream failed" }), DONE));
      expect(parts).toEqual([{ type: "error", cause, recoverable: true }]);
    });
  });

  it("speaks the reply of a turn that recovers from an error event", async () => {
    const failedTool = event("error", { error: 'Tool "enter_flow" args invalid' });
    expect(await partsFrom(failedTool, textDelta("Which day suits you?"), DONE)).toEqual([
      { type: "text-delta", text: "Which day suits you?" },
      { type: "finish", reason: "stop", text: "Which day suits you?" },
    ]);
  });

  it("maps a client-message kuralle event to a client-message ReasoningPart, mid-stream", async () => {
    const clientMessage = {
      type: "client-message",
      payload: { card: "invoice", amount: 42 },
    } satisfies KuralleStreamPart;
    expect(await partsFrom(textDelta("Here is your invoice."), clientMessage, DONE)).toEqual([
      { type: "text-delta", text: "Here is your invoice." },
      { type: "client-message", payload: { card: "invoice", amount: 42 } },
      { type: "finish", reason: "stop", text: "Here is your invoice." },
    ]);
  });

  it("returns without yielding when turn.signal is already aborted", async () => {
    const { parts } = await run([textDelta("should not appear"), DONE], { signal: AbortSignal.abort() });
    expect(parts).toEqual([]);
  });

  it("passes only userText to run, not turn.messages", async () => {
    const { runOpts } = await run([DONE], {
      userText: "What is my name?",
      messages: [
        { role: "system", content: "ignored" },
        { role: "user", content: "also ignored" },
      ],
    });
    expect(runOpts?.input).toBe("What is my name?");
    expect(runOpts?.sessionId).toBe(SESSION_ID);
  });

  it("flow resume pre-appends user message and omits input", async () => {
    const userText = "Priya, CS masters, Friday";
    const stored = storedSession([{ role: "assistant", content: "What is your name?" }], {
      activeFlow: "book-advisor-appointment",
    });
    const opts = await buildKuralleTurnRunOptions(stored.runtime, { sessionId: SESSION_ID, userText });

    expect(opts.input).toBeUndefined();
    expect(opts.historyDelta).toBeUndefined();
    expect(stored.messages().at(-1)).toEqual({ role: "user", content: userText });
    expect(stored.runMessages().at(-1)).toEqual({ role: "user", content: userText });
  });

  it("rewriteLastAssistant truncates only when spoken prefix is shorter", () => {
    const messages: KuralleMessageLike[] = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello there friend" },
    ];
    expect(rewriteLastAssistant(messages, "Hello")).toEqual([
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
    ]);
    expect(rewriteLastAssistant(messages, "Hello there friend")).toStrictEqual(messages);
  });

  it("after barge-in abort, reconciles persisted assistant message to spoken prefix", async () => {
    const empty = storedSession([]);
    await reconcileSpokenPrefix(empty.runtime, SESSION_ID, "Hello");
    expect(empty.messages()).toEqual([]);

    const stored = storedSession([{ role: "assistant", content: "Hello there friend" }]);
    await reconcileSpokenPrefix(stored.runtime, SESSION_ID, "Hello");
    expect(stored.messages().at(-1)).toEqual({ role: "assistant", content: "Hello" });
  });

  it("reconcileSpokenPrefix rewrites durable run messages", async () => {
    const stored = storedSession([{ role: "assistant", content: "full reply text" }], {});
    await reconcileSpokenPrefix(stored.runtime, SESSION_ID, "full");
    expect(stored.messages().at(-1)).toEqual({ role: "assistant", content: "full" });
    expect(stored.runMessages().at(-1)).toEqual({ role: "assistant", content: "full" });
  });
});
