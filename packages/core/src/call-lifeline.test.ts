import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceAgentSession, type VoiceAgentSessionConfig } from "./voice-agent-session.js";
import { Route, callTransfer, sessionDisconnect, type CallControl, type PipelineBus, type VoicePlugin } from "./index.js";
import { ErrorCategory, SessionState } from "./packets.js";
import { collectPackets, pushPacket } from "./testing.js";

const SAMPLE_RATE_HZ = 16_000;
const MS_PER_WORD = 100;
const SORRY = "Sorry, please say that again.";
const REPEAT = "I did not hear you.";
const SOMETHING_BROKE = "Something broke.";
const NOT_CONNECTED = "I could not connect you.";

type VoiceBehaviour = "speaks" | "is silent" | "never answers" | "fails";

class ScriptedVoice implements VoicePlugin {
  behaviour: VoiceBehaviour = "speaks";
  isFixedByRestart = false;
  starts = 0;
  readonly spoken: string[] = [];
  private readonly texts = new Map<string, string[]>();
  private offs: Array<() => void> = [];

  async initialize(bus: PipelineBus): Promise<void> {
    this.starts += 1;
    if (this.starts > 1) await connect();
    if (this.starts > 1 && this.isFixedByRestart) this.behaviour = "speaks";
    this.offs = [
      bus.on("tts.text", ({ contextId, text }) => {
        this.texts.set(contextId, [...(this.texts.get(contextId) ?? []), text]);
      }),
      bus.on("tts.done", ({ contextId }) => {
        const text = this.texts.get(contextId)?.join(" ") ?? "";
        if (!text || this.behaviour === "never answers") return;
        if (this.behaviour === "fails") return fail(bus, "tts", contextId);
        if (this.behaviour === "speaks") {
          this.spoken.push(text);
          const samples = (text.split(" ").length * MS_PER_WORD * SAMPLE_RATE_HZ) / 1000;
          pushPacket(bus, "tts.audio", contextId, { audio: new Uint8Array(samples * 2), sampleRateHz: SAMPLE_RATE_HZ });
        }
        pushPacket(bus, "tts.end", contextId);
      }),
    ];
  }

  async close(): Promise<void> {
    for (const off of this.offs.splice(0)) off();
  }
}

class ScriptedHearing implements VoicePlugin {
  starts = 0;
  frames = 0;
  isBroken = false;
  problem = "no route to host";
  private off = (): void => {};

  async initialize(bus: PipelineBus): Promise<void> {
    if (this.isBroken) throw new Error(this.problem);
    this.starts += 1;
    if (this.starts > 1) await connect();
    this.off = bus.on("stt.audio", () => {
      this.frames += 1;
    });
  }

  async close(): Promise<void> {
    this.off();
  }
}

const connect = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

function fail(bus: PipelineBus, component: "stt" | "tts" | "llm", contextId = "", isRecoverable = true): void {
  pushPacket(bus, `${component}.error`, contextId, {
    component,
    category: isRecoverable ? ErrorCategory.NetworkTimeout : ErrorCategory.Authentication,
    cause: new Error("provider down"),
    isRecoverable,
  });
}

const open: VoiceAgentSession[] = [];

async function call(control: CallControl = {}, config: Partial<VoiceAgentSessionConfig> = {}) {
  const voice = new ScriptedVoice();
  const hearing = new ScriptedHearing();
  const session = new VoiceAgentSession({
    plugins: { tts: {}, stt: {} },
    errorFallbackText: SORRY,
    repeatRequestText: REPEAT,
    errorGoodbyeText: SOMETHING_BROKE,
    transferFailedText: NOT_CONNECTED,
    ...config,
  });
  session.registerPlugin("tts", voice);
  session.registerPlugin("stt", hearing);
  open.push(session);
  const closed: Array<{ reason: string; failed: boolean; atMs: number }> = [];
  session.on("closed", ({ reason, failed }) => closed.push({ reason, failed, atMs: Date.now() }));
  session.attachCallControl(control);
  await session.start();
  const { bus } = session;
  return {
    session,
    bus,
    voice,
    hearing,
    closed,
    reply(contextId: string, text: string): void {
      pushPacket(bus, "llm.delta", contextId, { text });
      pushPacket(bus, "llm.done", contextId, { text });
    },
    makeSound(contextId: string, durationMs: number): Promise<unknown> {
      pushPacket(bus, "vad.speech_started", contextId, { confidence: 1 });
      return vi.advanceTimersByTimeAsync(durationMs / 2).then(() => {
        pushPacket(bus, "vad.speech_activity", contextId, { isAsync: true });
        return vi.advanceTimersByTimeAsync(durationMs / 2).then(() => pushPacket(bus, "vad.speech_ended", contextId));
      });
    },
  };
}

const pass = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const hangUpNow = (reason: string, announcement?: string) => sessionDisconnect("turn-1", Date.now(), reason, announcement);
const transferNow = (announcement?: string) => callTransfer("turn-1", Date.now(), "cold", "+15550100", undefined, announcement);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((session) => session.close()));
});

describe("ending a call", () => {
  it("lets the agent finish the sentence it is saying", async () => {
    const { bus, closed, reply } = await call();
    reply("turn-1", "Thank you for calling, goodbye.");
    await pass(100);
    bus.push(Route.Critical, hangUpNow("done"));

    await pass(300);
    expect(closed).toEqual([]);
    await pass(200);
    expect(closed).toEqual([{ reason: "done", failed: false, atMs: 500 }]);
  });

  it("waits for the reply the model is still writing", async () => {
    const { bus, voice, closed, reply } = await call();
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "That is all.", transcripts: [] });
    await pass(10);
    bus.push(Route.Critical, hangUpNow("done"));
    await pass(1000);
    expect(closed).toEqual([]);
    reply("turn-1", "Goodbye then.");
    await pass(300);
    expect(voice.spoken).toEqual(["Goodbye then."]);
    expect(closed).toMatchObject([{ reason: "done" }]);
  });

  it("speaks the announcement after what was already queued", async () => {
    const { bus, voice, closed } = await call();
    pushPacket(bus, "inject.message", "last", { text: "Your booking is confirmed." });
    bus.push(Route.Critical, hangUpNow("done", "Goodbye!"));
    await pass(1000);
    expect(voice.spoken).toEqual(["Your booking is confirmed.", "Goodbye!"]);
    expect(closed).toMatchObject([{ reason: "done", atMs: 400 }]);
  });

  it("closes only when the phone company confirms that the caller heard it", async () => {
    let confirm = (): void => {};
    const whenHeard = () => new Promise<void>((resolve) => (confirm = resolve));
    const { bus, closed } = await call({ whenHeard });
    bus.push(Route.Critical, hangUpNow("done", "Goodbye!"));
    await pass(2000);
    expect(closed).toEqual([]);
    confirm();
    await pass(0);
    expect(closed).toMatchObject([{ reason: "done", atMs: 2000 }]);
  });

  it("does not wait for ever for that confirmation", async () => {
    const { bus, closed } = await call({ whenHeard: () => new Promise(() => {}) });
    bus.push(Route.Critical, hangUpNow("done", "Goodbye!"));
    await pass(6000);
    expect(closed).toMatchObject([{ reason: "done", failed: false }]);
  });

  it("stops listening to the caller once it says goodbye", async () => {
    const { session, bus, hearing } = await call();
    const turns = collectPackets(session.bus, "user.input");
    bus.push(Route.Critical, hangUpNow("done", "Goodbye and thank you for calling."));
    await pass(50);
    pushPacket(bus, "user.audio_received", "turn-2", { audio: new Uint8Array(640), sampleRateHz: SAMPLE_RATE_HZ });
    pushPacket(bus, "eos.turn_complete", "turn-2", { text: "Bye.", transcripts: [] });
    await pass(50);
    expect(hearing.frames).toBe(0);
    expect(turns).toEqual([]);
  });

  it("says goodbye after the reply the model is still writing, not in the middle of it", async () => {
    const { bus, voice, closed } = await call();
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "cancel it", transcripts: [] });
    await pass(10);
    pushPacket(bus, "llm.delta", "turn-1", { text: "Your booking is cancelled. " });
    bus.push(Route.Critical, hangUpNow("done", "Goodbye!"));
    await pass(50);
    pushPacket(bus, "llm.delta", "turn-1", { text: "You get your money back on Friday." });
    pushPacket(bus, "llm.done", "turn-1", { text: "" });
    await pass(3_000);
    expect(voice.spoken).toEqual(["Your booking is cancelled. You get your money back on Friday.", "Goodbye!"]);
    expect(closed).toHaveLength(1);
  });

  it("does not let late words of the caller cut or withdraw the last sentence", async () => {
    const { bus, voice, closed, reply } = await call();
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "that is all", transcripts: [] });
    pushPacket(bus, "vad.speech_started", "turn-2", { confidence: 1 });
    await pass(100);
    bus.push(Route.Critical, hangUpNow("done"));
    await pass(50);
    pushPacket(bus, "stt.interim", "turn-2", { text: "thank you very much" });
    await pass(50);
    reply("turn-1", "Goodbye and thank you for calling us today.");
    await pass(100);
    pushPacket(bus, "stt.result", "turn-2", { text: "thank you very much", confidence: 1 });
    await pass(3_000);
    expect(voice.spoken).toEqual(["Goodbye and thank you for calling us today."]);
    expect(closed).toEqual([{ reason: "done", failed: false, atMs: 1_000 }]);
  });

  it("does not wait for a reply that a newer turn replaced", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    open.push(session);
    const { bus } = session;
    const closed: unknown[] = [];
    session.on("closed", (event) => closed.push(event));
    await session.start();
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "first", transcripts: [] });
    await pass(10);
    pushPacket(bus, "eos.turn_complete", "turn-2", { text: "second", transcripts: [] });
    await pass(10);
    pushPacket(bus, "llm.done", "turn-2", { text: "Hello." });
    await pass(1_000);
    bus.push(Route.Critical, hangUpNow("done"));
    await pass(0);
    expect(closed).toHaveLength(1);
  });

  it("asks the phone company to hang up, and tries again when it refuses", async () => {
    const hangUp = vi.fn(async () => "refused" as const);
    const { bus, closed } = await call({ hangUp });
    bus.push(Route.Critical, hangUpNow("done"));
    await pass(10);
    expect(hangUp).toHaveBeenCalledTimes(2);
    expect(closed).toMatchObject([{ reason: "done" }]);
  });

  it("closes at once when the caller hangs up during the goodbye", async () => {
    const hangUp = vi.fn(async () => "accepted" as const);
    const { session, bus, closed } = await call({ hangUp });
    bus.push(Route.Critical, hangUpNow("done", "Goodbye and thank you for calling."));
    await pass(100);
    await Promise.all([session.close(), pass(10)]);
    await pass(5000);
    expect(closed).toMatchObject([{ reason: "done", atMs: 100 }]);
    expect(hangUp).not.toHaveBeenCalled();
  });
});

describe("handing the caller to a person", () => {
  it("announces the transfer, transfers, and then lets go of the call", async () => {
    const transfer = vi.fn(async () => "accepted" as const);
    const { bus, voice, closed } = await call({ transfer });
    bus.push(Route.Main, transferNow("One moment please."));
    await pass(200);
    expect(transfer).not.toHaveBeenCalled();
    await pass(200);
    expect(voice.spoken).toEqual(["One moment please."]);
    expect(transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: "+15550100" }));
    expect(closed).toMatchObject([{ reason: "transferred", failed: false }]);
  });

  it("tells the caller and carries on when the transfer is refused", async () => {
    const { session, bus, voice, hearing, closed } = await call({ transfer: async () => "refused" });
    bus.push(Route.Main, transferNow());
    await pass(1000);
    expect(voice.spoken).toEqual([NOT_CONNECTED]);
    expect(closed).toEqual([]);
    expect(session.state).toBe(SessionState.Ready);
    pushPacket(bus, "user.audio_received", "turn-2", { audio: new Uint8Array(640), sampleRateHz: SAMPLE_RATE_HZ });
    expect(hearing.frames).toBe(1);
  });

  it("never hangs up when the answer to the transfer was lost, as a person may have picked up", async () => {
    const hangUp = vi.fn(async () => "accepted" as const);
    const { bus, closed } = await call({ hangUp, transfer: () => Promise.reject(new Error("socket hang up")) });
    bus.push(Route.Main, transferNow());
    await pass(10_000);
    expect(closed).toMatchObject([{ reason: "transferred" }]);
    expect(hangUp).not.toHaveBeenCalled();
  });
});

describe("losing the speech recogniser", () => {
  it("starts it again and asks the caller to repeat", async () => {
    const { session, bus, voice, hearing } = await call();
    for (let i = 0; i < 20; i += 1) fail(bus, "stt");
    await pass(1000);
    expect(hearing.starts).toBe(2);
    expect(voice.spoken).toEqual([SORRY]);
    expect(session.state).toBe(SessionState.Ready);
  });

  it("does not interrupt a reply to say sorry when the caller was not speaking", async () => {
    const { bus, voice, hearing, reply } = await call();
    reply("turn-1", "Your parcel arrives on Friday.");
    await pass(100);
    fail(bus, "stt");
    await pass(1000);
    expect(hearing.starts).toBe(2);
    expect(voice.spoken).toEqual(["Your parcel arrives on Friday."]);
  });

  it("keeps trying to reach a recogniser that is away for a moment", async () => {
    const { session, bus, hearing, closed } = await call();
    hearing.isBroken = true;
    hearing.problem = "Unexpected server response: 503";
    fail(bus, "stt");
    await pass(2500);
    hearing.isBroken = false;
    await pass(10_000);
    expect(hearing.starts).toBe(2);
    expect(closed).toEqual([]);
    expect(session.state).toBe(SessionState.Ready);
  });

  it("does not keep the caller waiting for a recogniser that stays away", async () => {
    const rescue = vi.fn(async () => "accepted" as const);
    const { bus, voice, hearing, closed } = await call({ rescue });
    hearing.isBroken = true;
    hearing.problem = "Unexpected server response: 503";
    fail(bus, "stt");
    await pass(9000);
    expect(voice.spoken.at(-1)).toBe(SOMETHING_BROKE);
    expect(rescue).toHaveBeenCalledOnce();
    expect(closed).toEqual([expect.objectContaining({ failed: true })]);
  });

  it("starts it again as often as needed while the caller is heard in between", async () => {
    const { session, bus, hearing } = await call();
    for (let i = 0; i < 4; i += 1) {
      fail(bus, "stt");
      await pass(1000);
      pushPacket(bus, "stt.interim", "turn-1", { text: "hello" });
      await pass(10);
    }
    expect(hearing.starts).toBe(5);
    expect(session.state).toBe(SessionState.Ready);
  });

  it.each([
    ["it fails again before a word is heard", (bus: PipelineBus) => fail(bus, "stt")],
    ["it reports that it cannot work at all", (bus: PipelineBus) => fail(bus, "stt", "", false)],
  ])("says so and hands the caller over when %s", async (_case, failAgain) => {
    const rescue = vi.fn(async () => "accepted" as const);
    const { bus, voice, closed } = await call({ rescue });
    fail(bus, "stt");
    await pass(1000);
    failAgain(bus);
    await pass(1000);
    expect(voice.spoken).toEqual([SORRY, SOMETHING_BROKE]);
    expect(rescue).toHaveBeenCalledOnce();
    expect(closed).toMatchObject([{ reason: expect.stringMatching(/^stt_error: /), failed: true }]);
  });

  it("hands the caller over when it cannot be started again, and hangs up when nobody takes them", async () => {
    const hangUp = vi.fn(async () => "accepted" as const);
    const { bus, voice, hearing, closed } = await call({ hangUp, rescue: async () => "refused" });
    hearing.isBroken = true;
    fail(bus, "stt");
    await pass(2000);
    expect(voice.spoken).toContain(SOMETHING_BROKE);
    expect(hangUp).toHaveBeenCalledOnce();
    expect(closed).toMatchObject([{ failed: true }]);
  });
});

describe("losing the voice", () => {
  it.each(["fails", "is silent", "never answers"] as const)(
    "starts a voice that %s again and says sorry for the lost reply",
    async (behaviour) => {
      const { session, voice, reply } = await call();
      voice.behaviour = behaviour;
      voice.isFixedByRestart = true;
      reply("turn-1", "Your parcel arrives on Friday.");
      await pass(behaviour === "never answers" ? 6500 : 1500);
      expect(voice.starts).toBe(2);
      expect(voice.spoken).toEqual([SORRY]);
      expect(session.state).toBe(SessionState.Ready);
    },
  );

  it.each(["fails", "is silent", "never answers"] as const)(
    "hands the caller over when a voice that %s stays that way",
    async (behaviour) => {
      const rescue = vi.fn(async () => "accepted" as const);
      const { voice, closed, reply } = await call({ rescue });
      voice.behaviour = behaviour;
      reply("turn-1", "Your parcel arrives on Friday.");
      await pass(12_000);
      expect(voice.spoken).toEqual([]);
      expect(rescue).toHaveBeenCalledOnce();
      expect(closed).toMatchObject([{ reason: "tts_error: network_timeout", failed: true }]);
    },
  );

  it("speaks a whole reply that began while it was starting again", async () => {
    const { bus, voice, closed } = await call();
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "how do I take them", transcripts: [] });
    fail(bus, "tts");
    await pass(10);
    pushPacket(bus, "llm.delta", "turn-1", { text: "Do not take both pills. " });
    await pass(100);
    pushPacket(bus, "llm.delta", "turn-1", { text: "Take one after lunch." });
    pushPacket(bus, "llm.done", "turn-1", { text: "" });
    await pass(8_000);
    expect(voice.spoken).toEqual(["Do not take both pills. Take one after lunch."]);
    expect(closed).toEqual([]);
  });

  it("still asks a silent caller whether they are there when no apology is set", async () => {
    const { bus, voice, closed } = await call({}, { errorFallbackText: "" });
    voice.behaviour = "fails";
    voice.isFixedByRestart = true;
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "hello", transcripts: [] });
    pushPacket(bus, "llm.delta", "turn-1", { text: "Your parcel is here." });
    pushPacket(bus, "llm.done", "turn-1", { text: "" });
    await pass(20_000);
    expect(voice.spoken).toEqual(["Are you still there?"]);
    await pass(60_000);
    expect(closed).toHaveLength(1);
  });

  it("does not call a healthy voice silent when a new turn cancelled what it was about to say", async () => {
    const { bus, voice, reply } = await call();
    const errors = collectPackets(bus, "tts.error");
    voice.behaviour = "never answers";
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "hello", transcripts: [] });
    await pass(10);
    pushPacket(bus, "inject.message", "notice", { text: "One moment, please." });
    await pass(10);
    pushPacket(bus, "eos.turn_complete", "turn-2", { text: "where is my order", transcripts: [] });
    await pass(10);
    voice.behaviour = "speaks";
    reply("turn-2", "It arrives on Friday.");
    await pass(8_000);
    expect(errors).toEqual([]);
    expect(voice.starts).toBe(1);
  });

  it("starts it again quietly when nothing was being said", async () => {
    const { bus, voice } = await call();
    fail(bus, "tts");
    await pass(1000);
    expect(voice.starts).toBe(2);
    expect(voice.spoken).toEqual([]);
  });
});

describe("losing the model", () => {
  it("apologises twice, and hands the caller over the third time in a row", async () => {
    const rescue = vi.fn(async () => "accepted" as const);
    const { bus, voice, closed } = await call({ rescue });
    for (const turn of ["turn-1", "turn-2", "turn-3"]) {
      fail(bus, "llm", turn);
      await pass(1000);
    }
    expect(voice.spoken.slice(0, 2)).toEqual([SORRY, SORRY]);
    expect(voice.spoken.at(-1)).toBe(SOMETHING_BROKE);
    expect(rescue).toHaveBeenCalledOnce();
    expect(closed).toMatchObject([{ reason: "llm_error: network_timeout", failed: true }]);
  });
});

describe("sound without words", () => {
  it("asks the caller to repeat when a sound stopped the agent and no words came", async () => {
    const { bus, voice, reply, makeSound } = await call({}, { minInterruptionMs: 100 });
    reply("turn-1", "Your parcel arrives on Friday between nine and noon at your door.");
    await pass(200);
    const interrupts = collectPackets(bus, "interrupt.tts");
    await makeSound("turn-2", 400);
    expect(interrupts).toHaveLength(1);
    await pass(4000);
    expect(voice.spoken.at(-1)).toBe(REPEAT);
  });

  describe("when a guess stopped the agent", () => {
    const cutOffByGuess = async () => {
      const made = await call({}, { endpointingOwner: "provider_stt", minInterruptionMs: 100, idleTimeout: { durationMs: 0 } });
      made.reply("turn-1", "Your parcel arrives on Friday between nine and noon at your door.");
      await pass(200);
      const interrupts = collectPackets(made.bus, "interrupt.tts");
      const guess = () => pushPacket(made.bus, "stt.interim", "turn-2", { text: "to" });
      guess();
      await pass(200);
      expect(interrupts).toHaveLength(1);
      guess();
      return made;
    };

    it("asks the caller to repeat when the recogniser takes the guess back", async () => {
      const { voice } = await cutOffByGuess();
      await pass(5900);
      expect(voice.spoken).toHaveLength(1);
      await pass(200);
      expect(voice.spoken.slice(1)).toEqual([REPEAT]);
      await pass(20_000);
      expect(voice.spoken).toHaveLength(2);
    });

    it("answers instead when the recogniser finishes the turn", async () => {
      const { bus, voice } = await cutOffByGuess();
      bus.on("stt.finalize", ({ contextId }) => pushPacket(bus, "eos.turn_complete", contextId, { text: "two", transcripts: [] }));
      const turns = collectPackets(bus, "user.input");
      await pass(20_000);
      expect(turns).toMatchObject([{ text: "two" }]);
      expect(voice.spoken).toHaveLength(1);
    });

    it("lets a caller who keeps talking finish", async () => {
      const { bus, voice } = await cutOffByGuess();
      for (let i = 0; i < 10; i += 1) {
        await pass(4000);
        pushPacket(bus, "stt.interim", "turn-2", { text: "to my new address" });
      }
      expect(voice.spoken).toHaveLength(1);
    });
  });

  it("says nothing when the words arrive", async () => {
    const { bus, voice, reply, makeSound } = await call({}, { minInterruptionMs: 100 });
    reply("turn-1", "Your parcel arrives on Friday between nine and noon at your door.");
    await pass(200);
    await makeSound("turn-2", 400);
    await pass(500);
    pushPacket(bus, "stt.interim", "turn-2", { text: "wait" });
    await pass(4000);
    expect(voice.spoken).toHaveLength(1);
  });

  it("starts the recogniser again after two long speeches it did not hear, but never ends the call for it", async () => {
    const { session, voice, hearing, makeSound } = await call({}, { idleTimeout: { durationMs: 0 } });
    for (let i = 0; i < 6; i += 1) {
      await makeSound(`turn-${String(i)}`, 2000);
      await pass(4000);
    }
    expect(hearing.starts).toBe(2);
    expect(voice.spoken).toEqual([SORRY]);
    expect(session.state).toBe(SessionState.Ready);
  });
});

describe("waiting for a slow tool", () => {
  const startTool = (bus: PipelineBus, toolId = "1", toolName = "find_order") =>
    pushPacket(bus, "llm.tool_call", "turn-1", { toolId, toolName, toolArgs: {} });
  const finishTool = (bus: PipelineBus, toolId = "1", toolName = "find_order") =>
    pushPacket(bus, "llm.tool_result", "turn-1", { toolId, toolName, result: "ok" });
  const waitingLines = (say: (info: { toolName: string; waitedMs: number; saidBefore: number }) => string | undefined) => ({
    waitingLines: { afterMs: 3000, everyMs: 5000, say },
  });
  const heardAt = (bus: PipelineBus): Array<[number, string]> => {
    const lines: Array<[number, string]> = [];
    bus.on("tts.text", ({ text }) => {
      lines.push([Date.now(), text]);
      pushPacket(bus, "tts.audio", "turn-1", { audio: new Uint8Array(32_000), sampleRateHz: SAMPLE_RATE_HZ });
    });
    return lines;
  };

  it("speaks after the line has really been quiet, and counts again from the end of what was said", async () => {
    const { bus } = await call({}, waitingLines(({ toolName, saidBefore }) => `${toolName} ${String(saidBefore)}`));
    const lines = heardAt(bus);
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "Where is it?", transcripts: [] });
    pushPacket(bus, "llm.delta", "turn-1", { text: "Let me look." });
    startTool(bus);
    await pass(11_000);
    finishTool(bus);
    await pass(3000);
    expect(lines).toEqual([
      [0, "Let me look."],
      [4000, "find_order 0"],
      [10_000, "find_order 1"],
    ]);
  });

  it("does not take a slow tool for a broken voice", async () => {
    const { session, bus, voice, reply } = await call();
    const abandoned = collectPackets(bus, "interrupt.llm");
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "Where is it?", transcripts: [] });
    pushPacket(bus, "tts.audio", "turn-1", { audio: new Uint8Array(32_000), sampleRateHz: SAMPLE_RATE_HZ });
    startTool(bus);
    await pass(40_000);
    finishTool(bus);
    reply("turn-1", "It arrives today.");
    await pass(100);
    expect(abandoned).toEqual([]);
    expect(voice.starts).toBe(1);
    expect(voice.spoken).toEqual(["It arrives today."]);
    expect(session.state).toBe(SessionState.Ready);
  });

  it("stays silent when there is nothing to say", async () => {
    const waited: number[] = [];
    const { bus } = await call({}, waitingLines(({ waitedMs }) => void waited.push(waitedMs)));
    const lines = heardAt(bus);
    startTool(bus);
    await pass(7000);
    expect(waited).toEqual([3000, 6000]);
    expect(lines).toEqual([]);
  });

  it("counts one wait across the tools of one turn", async () => {
    const { bus } = await call({}, waitingLines(({ toolName, waitedMs }) => `${toolName} ${String(waitedMs)}`));
    const lines = heardAt(bus);
    startTool(bus);
    await pass(2000);
    finishTool(bus);
    startTool(bus, "2", "find_courier");
    await pass(1500);
    expect(lines).toEqual([[3000, "find_courier 3000"]]);
  });

  it("speaks when the speech-to-text provider ended the turn and no detector reported silence", async () => {
    const { bus } = await call({}, waitingLines(() => "Still looking."));
    const lines = heardAt(bus);
    pushPacket(bus, "vad.speech_started", "turn-1", { confidence: 1 });
    await pass(1000);
    pushPacket(bus, "eos.turn_complete", "turn-1", { text: "Where is it?", transcripts: [] });
    startTool(bus);
    await pass(3500);
    expect(lines).toEqual([[4000, "Still looking."]]);
  });

  it("does not talk over the caller", async () => {
    const { bus } = await call({}, waitingLines(() => "Still looking."));
    const lines = heardAt(bus);
    startTool(bus);
    await pass(2500);
    pushPacket(bus, "vad.speech_started", "turn-2", { confidence: 1 });
    await pass(2000);
    pushPacket(bus, "vad.speech_ended", "turn-2");
    await pass(2900);
    expect(lines).toEqual([]);
    await pass(200);
    expect(lines).toEqual([[7500, "Still looking."]]);
  });

  it.each([
    ["the caller interrupts", (bus: PipelineBus) => pushPacket(bus, "interrupt.detected", "turn-1", { source: "client" })],
    ["the call is ending", (bus: PipelineBus) => bus.push(Route.Critical, hangUpNow("done"))],
  ])("says nothing more once %s", async (_case, stop) => {
    const { bus } = await call({ whenHeard: () => new Promise(() => {}) }, waitingLines(() => "Still looking."));
    const lines = heardAt(bus);
    startTool(bus);
    await pass(3000);
    expect(lines).toEqual([[3000, "Still looking."]]);
    stop(bus);
    await pass(20_000);
    expect(lines.filter(([, text]) => text === "Still looking.")).toHaveLength(1);
  });

  it("keeps the call when the function throws", async () => {
    const { session, bus } = await call({}, waitingLines(() => {
      throw new Error("no such line");
    }));
    const errors = collectPackets(bus, "pipeline.error");
    startTool(bus);
    await pass(20_000);
    expect(errors).toHaveLength(1);
    expect(session.state).toBe(SessionState.Ready);
  });
});
