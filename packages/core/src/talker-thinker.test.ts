import { describe, expect, it } from "vitest";
import {
  createTalkerThinkerReasoner,
  PipelineBusImpl,
  TALKER_THINKER_PROMPT_MIXIN,
  type Reasoner,
  type ReasonerPrewarmContext,
  type ReasonerTurn,
  type ReasoningPart,
  type TalkerThinkerOptions,
} from "./index.js";
import { collectPackets } from "./testing.js";

const say = (...chunks: string[]): ReasoningPart[] => chunks.map((text) => ({ type: "text-delta", text }));
const finish = (text = ""): ReasoningPart => ({ type: "finish", reason: "stop", text });
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function scripted(...parts: ReasoningPart[]) {
  const turns: ReasonerTurn[] = [];
  const reasoner: Reasoner = {
    stream(turn) {
      turns.push(turn);
      return (async function* () {
        yield* parts;
      })();
    },
  };
  return { reasoner, turns };
}

function manual() {
  const turns: ReasonerTurn[] = [];
  const queue: ReasoningPart[] = [];
  let ended = false;
  let wake = (): void => undefined;
  const reasoner: Reasoner = {
    async *stream(turn) {
      turns.push(turn);
      while (true) {
        const part = queue.shift();
        if (part) yield part;
        else if (ended) return;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
  return {
    reasoner,
    turns,
    emit(...parts: ReasoningPart[]) {
      queue.push(...parts);
      wake();
    },
    end() {
      ended = true;
      wake();
    },
  };
}

function turnFor(controller = new AbortController(), fields: Partial<ReasonerTurn> = {}): ReasonerTurn {
  return {
    userText: "When does it arrive?",
    messages: [{ role: "user", content: "When does it arrive?" }],
    signal: controller.signal,
    ...fields,
  };
}

async function collect(options: TalkerThinkerOptions, turn = turnFor()): Promise<ReasoningPart[]> {
  const parts: ReasoningPart[] = [];
  for await (const part of createTalkerThinkerReasoner(options).stream(turn)) parts.push(part);
  return parts;
}

const spokenText = (parts: readonly ReasoningPart[]) =>
  parts.map((part) => (part.type === "text-delta" ? part.text : "")).join("");

function liveTurn(talker: Reasoner, thinker: Reasoner, turn = turnFor()) {
  const parts: ReasoningPart[] = [];
  const iterator = createTalkerThinkerReasoner({ talker, thinker }).stream(turn)[Symbol.asyncIterator]();
  const done = (async () => {
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) parts.push(next.value);
  })();
  return { parts, done, iterator };
}

describe("createTalkerThinkerReasoner", () => {
  it("streams a direct answer without its label and never calls the Thinker", async () => {
    const talker = scripted(...say("DIR", "ECT:", " You're", " welcome."), finish("DIRECT: You're welcome."));
    const thinker = scripted(...say("unused"), finish());
    expect(await collect({ talker: talker.reasoner, thinker: thinker.reasoner })).toEqual([
      ...say("You're", " welcome."),
      finish("You're welcome."),
    ]);
    expect(thinker.turns).toEqual([]);
  });

  it("passes the other parts of a direct answer through", async () => {
    const card: ReasoningPart = { type: "client-message", payload: { card: "hours" } };
    const talker = scripted(...say("DIRECT: Open."), card, finish());
    const thinker = scripted();
    expect(await collect({ talker: talker.reasoner, thinker: thinker.reasoner })).toEqual([
      ...say("Open."),
      card,
      finish("Open."),
    ]);
  });

  it("starts the Thinker as soon as the label is read, while the lead-in is still streaming", async () => {
    const talker = manual();
    const thinker = manual();
    const { parts, done } = liveTurn(talker.reasoner, thinker.reasoner);

    talker.emit(...say("THINK:"));
    await settle();
    expect(thinker.turns).toHaveLength(1);
    expect(thinker.turns[0]).toMatchObject({ userText: "When does it arrive?" });

    talker.emit(...say(" Let me", " check."));
    await settle();
    expect(spokenText(parts)).toBe("Let me check.");

    thinker.emit(...say("It arrives Friday."), finish());
    talker.end();
    await done;
    expect(parts.at(-1)).toEqual(finish("Let me check. It arrives Friday."));
  });

  it("speaks a Thinker answer that is already waiting the moment the lead-in ends", async () => {
    const talker = manual();
    const lookup: ReasoningPart[] = [
      { type: "stage-timing", stage: "retrieval", durationMs: 40 },
      { type: "tool-call", toolId: "t1", toolName: "track", args: {} },
      { type: "tool-result", toolId: "t1", toolName: "track", result: "Friday" },
    ];
    const thinker = scripted(...lookup, ...say("It arrives ", "Friday."), finish());
    const { parts, done } = liveTurn(talker.reasoner, thinker.reasoner);

    talker.emit(...say("THINK: Let me check."));
    await settle();
    expect(parts).toEqual(say("Let me check."));

    talker.emit(finish());
    await done;
    expect(parts.slice(1)).toEqual([
      ...lookup,
      ...say(" It arrives ", "Friday."),
      finish("Let me check. It arrives Friday."),
    ]);
  });

  it.each([
    ["Latin text gets one space", "Let me check.", "It is Friday.", "Let me check. It is Friday."],
    ["existing spacing is kept", "Let me check. ", " It is Friday.", "Let me check. It is Friday."],
    ["Chinese text gets no space", "我查一下。", "星期五到。", "我查一下。星期五到。"],
  ])("joins the lead-in to the answer: %s", async (_case, leadIn, answer, expected) => {
    const talker = scripted(...say(`THINK: ${leadIn}`), finish());
    const thinker = scripted(...say(answer), finish());
    const parts = await collect({ talker: talker.reasoner, thinker: thinker.reasoner });
    expect(spokenText(parts)).toBe(expected);
    expect(parts.at(-1)).toEqual(finish(expected));
  });

  it.each([
    ["an unlabelled reply", [...say("It probably arrives on Monday."), finish()]],
    ["an empty reply", [finish()]],
    ["a label with nothing after it", [...say("DIRECT:"), finish()]],
    ["a failure before any label", [{ type: "error", cause: new Error("talker down"), recoverable: true } as const]],
  ])("lets the Thinker answer alone after %s from the Talker", async (_case, reply) => {
    const talker = scripted(...reply);
    const thinker = scripted(...say("It arrives Friday."), finish());
    expect(await collect({ talker: talker.reasoner, thinker: thinker.reasoner })).toEqual([
      ...say("It arrives Friday."),
      finish("It arrives Friday."),
    ]);
  });

  it("keeps the Thinker's answer when the Talker fails during its lead-in", async () => {
    const failure: ReasoningPart = { type: "error", cause: new Error("talker down"), recoverable: true };
    const talker = scripted(...say("THINK: One moment."), failure);
    const thinker = scripted(...say("It arrives Friday."), finish());
    const parts = await collect({ talker: talker.reasoner, thinker: thinker.reasoner });
    expect(parts.at(-1)).toEqual(finish("One moment. It arrives Friday."));
    expect(parts).not.toContainEqual(failure);
  });

  it("reports a failure in the middle of a direct answer", async () => {
    const failure: ReasoningPart = { type: "error", cause: new Error("talker down"), recoverable: true };
    const talker = scripted(...say("DIRECT: You're"), failure);
    const thinker = scripted(...say("unused"), finish());
    expect(await collect({ talker: talker.reasoner, thinker: thinker.reasoner })).toEqual([...say("You're"), failure]);
    expect(thinker.turns).toEqual([]);
  });

  it.each([
    ["yields an error part", false],
    ["throws", true],
  ])("reports a Thinker that %s after the lead-in", async (_case, throws) => {
    const cause = Object.assign(new Error("credit_balance_exhausted"), { statusCode: 402 });
    const talker = scripted(...say("THINK: Let me check."), finish());
    const thinker: Reasoner = {
      async *stream() {
        if (throws) throw cause;
        yield { type: "error", cause, recoverable: false };
      },
    };
    expect(await collect({ talker: talker.reasoner, thinker })).toEqual([
      ...say("Let me check."),
      { type: "error", cause, recoverable: false },
    ]);
  });

  it("stops both models and the stream on barge-in, even when a model ignores its signal", async () => {
    const controller = new AbortController();
    const talker = manual();
    const thinker = manual();
    const { parts, done } = liveTurn(talker.reasoner, thinker.reasoner, turnFor(controller));
    talker.emit(...say("THINK: Let me check."));
    await settle();

    controller.abort();
    await done;
    expect(talker.turns[0]!.signal.aborted).toBe(true);
    expect(thinker.turns[0]!.signal.aborted).toBe(true);
    expect(parts).toEqual(say("Let me check."));
  });

  it("stops both models when the consumer returns while waiting for the next part", async () => {
    const controller = new AbortController();
    const talker = manual();
    const thinker = manual();
    const { done, iterator } = liveTurn(talker.reasoner, thinker.reasoner, turnFor(controller));
    talker.emit(...say("THINK: Let me check."));
    await settle();

    await iterator.return?.();
    await done;
    expect(talker.turns[0]!.signal.aborted).toBe(true);
    expect(thinker.turns[0]!.signal.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  });

  it("stops listening to the turn's signal once the turn is over", async () => {
    const controller = new AbortController();
    let listeners = 0;
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (...args: Parameters<typeof add>) => {
      listeners += 1;
      add(...args);
    };
    signal.removeEventListener = (...args: Parameters<typeof remove>) => {
      listeners -= 1;
      remove(...args);
    };
    const talker = scripted(...say("DIRECT: Hi."), finish());
    await collect({ talker: talker.reasoner, thinker: scripted().reasoner }, turnFor(controller));
    expect(listeners).toBe(0);
  });

  it("calls neither model for a turn that was already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const talker = scripted();
    const thinker = scripted();
    expect(await collect({ talker: talker.reasoner, thinker: thinker.reasoner }, turnFor(controller))).toEqual([]);
    expect([...talker.turns, ...thinker.turns]).toEqual([]);
  });

  it("resumes a suspended run on the Thinker", async () => {
    const talker = scripted(...say("DIRECT: unused"), finish());
    const thinker = scripted(...say("Booked."), finish());
    const resume = { runId: "run-1", data: { approved: true } };
    const parts = await collect(
      { talker: talker.reasoner, thinker: thinker.reasoner },
      turnFor(undefined, { resume }),
    );
    expect(spokenText(parts)).toBe("Booked.");
    expect(thinker.turns[0]!.resume).toEqual(resume);
    expect(talker.turns).toEqual([]);
  });

  it("accepts custom labels and rejects ones it could not tell apart", async () => {
    const talker = scripted(...say("[fast] Hello."), finish());
    const options = { talker: talker.reasoner, thinker: scripted().reasoner };
    expect(spokenText(await collect({ ...options, directPrefix: "[fast]", thinkPrefix: "[slow]" }))).toBe("Hello.");
    expect(() => createTalkerThinkerReasoner({ ...options, directPrefix: "GO", thinkPrefix: "GO:" })).toThrow();
    expect(() => createTalkerThinkerReasoner({ ...options, directPrefix: " " })).toThrow();
  });

  it.each([
    ["direct", say("DIRECT: Hi.")],
    ["think", say("THINK: One moment.")],
    ["unlabelled", say("Hi there.")],
    ["unlabelled", []],
  ])("reports the %s route once", async (route, opening) => {
    const bus = new PipelineBusImpl();
    const metrics = collectPackets(bus, "metric.conversation");
    const running = bus.start();
    const thinker = scripted(...say("Answer."), finish());
    await collect({
      talker: scripted(...opening, finish()).reasoner,
      thinker: thinker.reasoner,
      bus,
      contextId: "call-1",
    });
    await settle();
    bus.stop();
    await running;
    expect(metrics).toEqual([
      expect.objectContaining({ contextId: "call-1", name: "talker_thinker.route", value: route }),
    ]);
  });

  it("prewarms both models", async () => {
    const warmed: Array<[string, ReasonerPrewarmContext]> = [];
    const warmable = (name: string): Reasoner => ({
      stream: scripted().reasoner.stream,
      prewarm: async (ctx) => void warmed.push([name, ctx]),
    });
    const ctx = { sessionId: "s1" };
    await createTalkerThinkerReasoner({ talker: warmable("talker"), thinker: warmable("thinker") }).prewarm(ctx);
    expect(warmed).toEqual([["talker", ctx], ["thinker", ctx]]);
    await createTalkerThinkerReasoner({ talker: scripted().reasoner, thinker: scripted().reasoner }).prewarm(ctx);
  });

  it("ships a prompt whose own examples are routed as they are labelled", async () => {
    const replies = TALKER_THINKER_PROMPT_MIXIN.split("Examples:")[1]!
      .split("\n")
      .filter((line) => /^[A-Z]+:/.test(line) && !line.startsWith("User:"));
    const routes = await Promise.all(
      replies.map(async (reply) => {
        const thinker = scripted(...say("Answer."), finish());
        await collect({ talker: scripted(...say(reply), finish()).reasoner, thinker: thinker.reasoner });
        return thinker.turns.length;
      }),
    );
    expect(routes).toEqual([0, 1]);
  });
});
