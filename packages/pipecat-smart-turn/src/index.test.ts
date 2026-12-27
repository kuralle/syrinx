import { describe, expect, it, vi } from "vitest";
import { PipelineBusImpl, VoiceAgentSession } from "@kuralle-syrinx/core";
import { pcm16SamplesToBytes } from "@kuralle-syrinx/core/audio";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";
import { LocalSmartTurnV3Predictor, PipecatEOSPlugin, type SmartTurnPredictor } from "./index.js";

const TURN = "turn-1";
const FRAME_10_MS = pcm16SamplesToBytes(new Int16Array(160));

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openEos(predictions: number[], config: Record<string, unknown>) {
  const audioInputs: Float32Array[] = [];
  const predictor: SmartTurnPredictor = {
    initialize: async () => {},
    predict: async (audio) => {
      audioInputs.push(audio);
      return predictions.shift() ?? 1;
    },
    close: async () => {},
  };
  const bus = new PipelineBusImpl();
  const started = bus.start();
  const plugin = new PipecatEOSPlugin(predictor);
  const completions = collectPackets(bus, "eos.turn_complete");
  const finalizeRequests = collectPackets(bus, "stt.finalize");
  const interims = collectPackets(bus, "eos.interim");
  await plugin.initialize(bus, config);
  return {
    audioInputs,
    completions,
    interims,
    finalized: () => finalizeRequests.map((packet) => packet.contextId),
    speechStarted: () => pushPacket(bus, "vad.speech_started", TURN, { confidence: 0.9 }),
    speechContinued: () => pushPacket(bus, "vad.speech_activity", TURN, { isAsync: true }),
    speechEnded: () => pushPacket(bus, "vad.speech_ended", TURN),
    audio: (audio: Uint8Array = FRAME_10_MS) => pushPacket(bus, "vad.audio", TURN, { audio }),
    interim: (text: string) => pushPacket(bus, "stt.interim", TURN, { text }),
    final: (text: string) => pushPacket(bus, "stt.result", TURN, { text, confidence: 0.95, language: "en-US" }),
    flush: (status: "pending" | "settled") => pushPacket(bus, "stt.finalize_status", TURN, { status }),
    ttsAudio: (audio: Uint8Array) => pushPacket(bus, "tts.audio", TURN, { audio, sampleRateHz: 16000 }),
    ttsEnd: () => pushPacket(bus, "tts.end", TURN),
    close: async () => {
      await plugin.close();
      bus.stop();
      await started;
    },
  };
}

const completed = (text: string) => [
  expect.objectContaining({ kind: "eos.turn_complete", contextId: TURN, text }),
];

describe("PipecatEOSPlugin", () => {
  it("emits interim EOS packets from interim transcripts", async () => {
    const t = await openEos([], {});
    t.interim("hello");
    await pause(10);
    expect(t.interims).toEqual([expect.objectContaining({ kind: "eos.interim", contextId: TURN, text: "hello" })]);
    await t.close();
  });

  it("finalizes after VAD stop and final STT result", async () => {
    const t = await openEos([0.9], { finalize_delay_ms: 5, max_delay_ms: 50 });
    t.speechStarted();
    t.final("hello world");
    t.speechEnded();
    await pause(30);

    expect(t.completions).toEqual(completed("hello world"));
    expect(t.completions[0]!.transcripts).toEqual([
      expect.objectContaining({ kind: "stt.result", text: "hello world" }),
    ]);
    expect(t.finalized()).toEqual([TURN]);
    await t.close();
  });

  it("holds a complete semantic endpoint until the turn has enough voiced PCM", async () => {
    const t = await openEos([0.9, 0.9], {
      finalize_delay_ms: 5,
      incomplete_fallback_ms: 1000,
      max_delay_ms: 0,
      min_speech_ms: 20,
    });
    t.speechStarted();
    await pause(0);
    t.audio();
    t.final("What are your office hours?");
    t.speechEnded();
    await pause(30);
    expect(t.completions).toEqual([]);

    t.speechStarted();
    await pause(0);
    t.audio();
    t.speechEnded();
    await pause(30);
    expect(t.completions).toEqual(completed("What are your office hours?"));
    await t.close();
  });

  it("releases the lock and processes turn 2 even when the client never sends playout-complete", async () => {
    const t = await openEos([0.9, 0.9], { finalize_delay_ms: 5, max_delay_ms: 50 });
    t.speechStarted();
    t.final("hello");
    t.speechEnded();
    await pause(30);
    expect(t.completions).toHaveLength(1);

    t.ttsAudio(pcm16SamplesToBytes(new Int16Array(320)));
    t.ttsEnd();
    await pause(700);

    t.speechStarted();
    t.final("goodbye");
    t.speechEnded();
    await pause(30);

    expect(t.completions).toHaveLength(2);
    expect(t.completions[1]?.text).toBe("goodbye");
    await t.close();
  });

  it("finalizes on max timeout even if VAD stop never arrives", async () => {
    const t = await openEos([], { finalize_delay_ms: 5, max_delay_ms: 10 });
    t.final("timeout final");
    await pause(30);
    expect(t.completions).toEqual(completed("timeout final"));
    await t.close();
  });

  it("does not max-finalize an early provider final while VAD still reports active speech", async () => {
    const t = await openEos([0.9], { finalize_delay_ms: 5, max_delay_ms: 10 });
    t.speechStarted();
    t.final("first half");
    await pause(30);
    expect(t.completions).toEqual([]);

    t.speechEnded();
    await pause(30);
    expect(t.completions).toEqual(completed("first half"));
    await t.close();
  });

  it.each([
    {
      name: "does not complete a turn for an incomplete smart-turn pause",
      predictions: [0.1, 0.9],
      config: { finalize_delay_ms: 5, max_delay_ms: 100 },
      continuation: "whether the petition is approved.",
      flushes: 1,
    },
    {
      name: "defers semantic mid-thought pauses even when smart turn approves the boundary",
      predictions: [0.9, 0.9],
      config: { finalize_delay_ms: 5, semantic_defer_fallback_ms: 100, incomplete_fallback_ms: 100 },
      continuation: "whether the petition is approved",
      flushes: 2,
    },
  ])("$name", async ({ predictions, config, continuation, flushes }) => {
    const t = await openEos(predictions, config);
    t.final("I need to know");
    t.speechEnded();
    await pause(20);
    expect(t.completions).toEqual([]);

    t.speechStarted();
    t.final(continuation);
    t.speechEnded();
    await pause(20);
    expect(t.completions).toEqual(completed(`I need to know ${continuation}`));
    expect(t.finalized()).toHaveLength(flushes);
    await t.close();
  });

  it.each([
    {
      name: "falls back after sustained silence when smart turn predicts an incomplete pause",
      config: {
        finalize_delay_ms: 5,
        max_delay_ms: 100,
        incomplete_fallback_ms: 10,
        semantic_shortcut_delay_ms: 5,
      },
      text: "finished despite low confidence",
      waitMs: 80,
    },
    {
      name: "shortcuts complete utterances when smart turn is uncertain",
      config: { finalize_delay_ms: 100, semantic_shortcut_delay_ms: 5, incomplete_fallback_ms: 100 },
      text: "What are your office hours?",
      waitMs: 20,
    },
  ])("$name", async ({ config, text, waitMs }) => {
    const t = await openEos([0.1], config);
    t.final(text);
    t.speechEnded();
    await pause(waitMs);
    expect(t.completions).toEqual(completed(text));
    await t.close();
  });

  it("requests STT finalization only after smart turn approves the boundary", async () => {
    const t = await openEos([0.9], { finalize_delay_ms: 5 });
    t.speechEnded();
    await pause(20);
    expect(t.finalized()).toEqual([TURN]);
    await t.close();
  });

  it("accumulates odd-byteOffset VAD PCM without constructing an unaligned Int16Array view", async () => {
    const t = await openEos([0.9], { finalize_delay_ms: 5 });
    const bytes = pcm16SamplesToBytes(new Int16Array([0, 32767, -32768, 16384]));
    const backing = new Uint8Array(bytes.byteLength + 1);
    backing.set(bytes, 1);
    const oddOffsetFrame = backing.subarray(1);
    expect(oddOffsetFrame.byteOffset % 2).toBe(1);

    t.audio(oddOffsetFrame);
    t.speechEnded();
    await pause(20);

    expect(t.finalized()).toEqual([TURN]);
    expect(t.audioInputs.map((input) => Array.from(input))).toEqual([[0, 32767 / 32768, -1, 0.5]]);
    await t.close();
  });

  it("honors semantic shortcut delay when VAD ends before the STT final", async () => {
    const text = "Thanks, that answers everything I needed to know today.";
    const t = await openEos([0.1], {
      finalize_delay_ms: 250,
      semantic_shortcut_delay_ms: 50,
      incomplete_fallback_ms: 2000,
      max_delay_ms: 0,
    });
    t.speechStarted();
    t.interim(text);
    t.speechEnded();
    await pause(10);
    expect(t.completions).toEqual([]);

    t.final(text);
    await pause(60);
    expect(t.completions).toHaveLength(1);
    await t.close();
  });

  it.each([
    {
      name: "does not shortcut low-confidence semantic partials before fallback",
      prediction: 0.1,
      config: { finalize_delay_ms: 5, semantic_shortcut_delay_ms: 5, incomplete_fallback_ms: 80, max_delay_ms: 0 },
      text: "I was wondering if I can still add biology",
      heldMs: 30,
      releasedMs: 130,
    },
    {
      name: "finalizes immediately when semantic defer expires still incomplete",
      prediction: 0.9,
      config: {
        finalize_delay_ms: 250,
        semantic_defer_fallback_ms: 40,
        incomplete_fallback_ms: 2000,
        max_delay_ms: 0,
      },
      text: "I need to know",
      heldMs: 10,
      releasedMs: 35,
    },
  ])("$name", async ({ prediction, config, text, heldMs, releasedMs }) => {
    const t = await openEos([prediction], config);
    t.final(text);
    t.speechEnded();
    await pause(heldMs);
    expect(t.completions).toEqual([]);

    await pause(releasedMs);
    expect(t.completions).toHaveLength(1);
    await t.close();
  });

  it("suppresses same-context duplicate completions while the assistant is still playing", async () => {
    const question = "Hi. I'm Maya Chen, and I can still add biology one oh one.";
    const t = await openEos([0.9, 0.9], { finalize_delay_ms: 5, max_delay_ms: 0 });
    t.speechStarted();
    t.final(question);
    t.speechEnded();
    await pause(20);
    expect(t.completions).toHaveLength(1);

    t.ttsAudio(new Uint8Array([1, 2, 3, 4]));
    t.speechStarted();
    t.final("and what form I should submit.");
    t.speechEnded();
    await pause(20);
    expect(t.completions).toEqual(completed(question));
    await t.close();
  });

  it("does not force-finalize semantic defer while speech is active again", async () => {
    const t = await openEos([0.9], {
      finalize_delay_ms: 250,
      semantic_defer_fallback_ms: 30,
      incomplete_fallback_ms: 2000,
      max_delay_ms: 0,
    });
    t.final("I need to know");
    t.speechEnded();
    await pause(10);
    t.speechStarted();
    await pause(50);
    expect(t.completions).toEqual([]);
    await t.close();
  });
});

describe("PipecatEOSPlugin — STT-quiet fallback (wedged VAD)", () => {
  it("completes the turn when transcripts go quiet but VAD never ends the segment", async () => {
    const t = await openEos([0.9], { finalize_delay_ms: 5, stt_quiet_fallback_ms: 40, max_delay_ms: 0 });
    t.speechStarted();
    t.final("what is the application deadline");
    await pause(10);
    expect(t.completions).toHaveLength(0);

    await pause(120);
    expect(t.completions).toEqual(completed("what is the application deadline"));
    await t.close();
  });

  it("does not fire the fallback while transcripts keep arriving", async () => {
    const t = await openEos([0.9], { finalize_delay_ms: 5, stt_quiet_fallback_ms: 60, max_delay_ms: 0 });
    t.speechStarted();
    t.final("first part");
    for (let i = 0; i < 4; i += 1) {
      await pause(30);
      t.interim(`still talking ${String(i)}`);
    }
    expect(t.completions).toHaveLength(0);
    await t.close();
  });
});

describe("PipecatEOSPlugin — absolute turn duration cap", () => {
  const CAP_ONLY = { finalize_delay_ms: 5, max_delay_ms: 0, stt_quiet_fallback_ms: 0 };

  it("force-finalizes under continuous input with no speech_ended or STT quiet", async () => {
    const t = await openEos([0.9], { ...CAP_ONLY, max_turn_duration_ms: 80 });
    t.speechStarted();
    t.final("Just want to understand what you can do.");
    for (let i = 0; i < 4; i += 1) {
      await pause(25);
      t.speechStarted();
      t.interim(`still talking ${String(i)}`);
      t.audio();
    }
    await pause(40);
    expect(t.completions).toEqual(completed("Just want to understand what you can do."));
    await t.close();
  });

  it("lets the caller's last words arrive before ending a turn that ran too long", async () => {
    const t = await openEos([], { ...CAP_ONLY, max_delay_ms: 500, max_turn_duration_ms: 40 });
    t.speechStarted();
    t.final("So I went into the account page.");
    await pause(50);
    expect(t.finalized()).toEqual([TURN]);
    t.flush("pending");
    t.speechContinued();
    await pause(70);
    expect(t.completions).toEqual([]);
    t.final("And tried to change it, but");
    t.flush("settled");
    await pause(5);
    expect(t.completions).toEqual(completed("So I went into the account page. And tried to change it, but"));
    await t.close();
  });

  it("does not force-finalize when max_turn_duration_ms is disabled", async () => {
    const t = await openEos([0.9], { ...CAP_ONLY, max_turn_duration_ms: 0 });
    t.speechStarted();
    t.final("never ends under continuous noise");
    for (let i = 0; i < 5; i += 1) {
      await pause(30);
      t.interim(`noise ${String(i)}`);
      t.audio();
    }
    expect(t.completions).toEqual([]);
    await t.close();
  });

  it("gives the caller the whole cap, however long the line was open before they spoke", async () => {
    const t = await openEos([0.9], { ...CAP_ONLY, max_turn_duration_ms: 80 });
    t.audio();
    await pause(60);
    t.speechStarted();
    t.final("I would like to move my appointment.");
    await pause(40);
    expect(t.completions).toEqual([]);
    await pause(120);
    expect(t.completions).toEqual(completed("I would like to move my appointment."));
    await t.close();
  });
});

it("answers an unfinished-looking transcript that arrives after the model said the turn was over", async () => {
  const t = await openEos([0.9], { semantic_defer_fallback_ms: 20 });
  t.speechStarted();
  t.speechEnded();
  await pause(5);
  t.final("I'd like to book a table for");
  await pause(60);
  expect(t.completions).toEqual(completed("I'd like to book a table for"));
  await t.close();
});

describe("PipecatEOSPlugin — last words still in the STT flush", () => {
  const HEARD = "Find a good therapist who specializes in care.";

  async function pauseWithSlowFlush(config: Record<string, unknown> = {}) {
    const t = await openEos([0.9], { finalize_delay_ms: 5, ...config });
    t.speechStarted();
    t.final(HEARD);
    t.speechEnded();
    await pause(2);
    t.flush("pending");
    await pause(30);
    return t;
  }

  it("holds the turn until the flush delivers them", async () => {
    const t = await pauseWithSlowFlush();
    expect(t.completions).toEqual([]);
    t.final("And anxiety management.");
    t.flush("settled");
    await pause(5);
    expect(t.completions).toEqual(completed(`${HEARD} And anxiety management.`));
    await t.close();
  });

  it("keeps listening when they show the caller stopped mid-sentence", async () => {
    const t = await openEos([0.9, 0.9], { finalize_delay_ms: 5 });
    t.speechStarted();
    t.final("I'm calling about my order.");
    t.speechEnded();
    await pause(2);
    t.flush("pending");
    t.final("I placed it last Tuesday, and");
    t.flush("settled");
    await pause(30);
    expect(t.completions).toEqual([]);

    t.speechStarted();
    t.final("everything looked fine.");
    t.speechEnded();
    await pause(30);
    expect(t.completions).toEqual(
      completed("I'm calling about my order. I placed it last Tuesday, and everything looked fine."),
    );
    await t.close();
  });

  it("asks for them when the latest update stops mid-phrase, instead of sitting out the fallback", async () => {
    const t = await openEos([0.9], { finalize_delay_ms: 5 });
    t.speechStarted();
    t.interim("Can you redirect the");
    t.speechEnded();
    await pause(5);
    expect(t.finalized()).toEqual([TURN]);
    t.flush("pending");
    t.final("Can you redirect the package?");
    t.flush("settled");
    await pause(30);
    expect(t.completions).toEqual(completed("Can you redirect the package?"));
    await t.close();
  });

  it("answers a question they complete, even though the model heard an unfinished sentence", async () => {
    const t = await openEos([0.1], { semantic_shortcut_delay_ms: 5, incomplete_fallback_ms: 1000 });
    t.speechStarted();
    t.interim("Can you still redirect it to the new");
    t.speechEnded();
    await pause(5);
    expect(t.finalized()).toEqual([TURN]);
    t.flush("pending");
    t.final("Can you still redirect it to the new address?");
    t.flush("settled");
    await pause(40);
    expect(t.completions).toEqual(completed("Can you still redirect it to the new address?"));
    await t.close();
  });

  it("leaves room after a statement when the model heard an unfinished sentence", async () => {
    const t = await openEos([0.1], { semantic_shortcut_delay_ms: 5, incomplete_fallback_ms: 150 });
    t.speechStarted();
    t.interim("My account number is four seven");
    t.speechEnded();
    await pause(5);
    t.flush("pending");
    t.final("My account number is four seven one.");
    t.flush("settled");
    await pause(60);
    expect(t.completions).toEqual([]);
    await pause(200);
    expect(t.completions).toEqual(completed("My account number is four seven one."));
    await t.close();
  });

  it("ends the turn as soon as the flush turns out to hold nothing", async () => {
    const t = await pauseWithSlowFlush();
    t.flush("settled");
    await pause(5);
    expect(t.completions).toEqual(completed(HEARD));
    await t.close();
  });

  it("stops waiting after max_delay_ms when the flush is never answered", async () => {
    const t = await pauseWithSlowFlush({ max_delay_ms: 60 });
    expect(t.completions).toEqual([]);
    await pause(60);
    expect(t.completions).toEqual(completed(HEARD));
    await t.close();
  });

  it("keeps the turn open when the caller resumes before the flush is answered", async () => {
    const t = await pauseWithSlowFlush();
    t.speechStarted();
    t.flush("settled");
    await pause(20);
    expect(t.completions).toEqual([]);
    await t.close();
  });
});

describe("PipecatEOSPlugin — early analysis", () => {
  const EARLY = { early_analysis_ms: 20, finalize_delay_ms: 5000, max_delay_ms: 0, stt_quiet_fallback_ms: 0 };

  async function hearSilence(t: Awaited<ReturnType<typeof openEos>>) {
    await pause(5);
    t.audio();
    t.audio();
    await pause(5);
  }

  it("fetches the transcript during the pause, and still waits for speech to end", async () => {
    const t = await openEos([0.9, 0.9], EARLY);
    t.speechStarted();
    await hearSilence(t);
    expect(t.finalized()).toEqual([TURN]);
    t.final("Move my appointment.");
    await pause(5);
    expect(t.completions).toEqual([]);
    t.speechEnded();
    await pause(5);
    expect(t.completions).toEqual(completed("Move my appointment."));
    expect(t.finalized()).toEqual([TURN]);
    await t.close();
  });

  it("keeps listening when the caller resumes after the early transcript", async () => {
    const t = await openEos([0.9, 0.9, 0.9], EARLY);
    t.speechStarted();
    await hearSilence(t);
    t.final("Move my appointment.");
    t.speechContinued();
    await hearSilence(t);
    t.final("To Friday.");
    t.speechEnded();
    await pause(5);
    expect(t.completions).toEqual(completed("Move my appointment. To Friday."));
    await t.close();
  });

  it("leaves the transcript alone when the model hears an unfinished turn", async () => {
    const t = await openEos([0.1], EARLY);
    t.speechStarted();
    await hearSilence(t);
    expect(t.finalized()).toEqual([]);
    await t.close();
  });
});

it("judges a quiet caller the same as a loud one", async () => {
  const predictor = new LocalSmartTurnV3Predictor();
  await predictor.initialize({});
  const loud = Float32Array.from({ length: 48_000 }, (_, i) => Math.sin(i / 11) * Math.sin(i / 1900) * 0.5);
  const heard = await predictor.predict(loud);
  const whispered = await predictor.predict(loud.map((sample) => sample / 10));
  await predictor.close();
  expect(whispered).toBeCloseTo(heard, 1);
});

it("gives a speculative reasoner the early end of turn it needs", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const session = new VoiceAgentSession({ plugins: {}, endpointingOwner: "smart_turn" });
  const predictor = { initialize: async () => {}, predict: async () => 1, close: async () => {} };
  session.registerPlugin("eos", new PipecatEOSPlugin(predictor));
  session.registerPlugin("bridge", { speculative: true, initialize: async () => {}, close: async () => {} });
  await session.start();
  await session.close();
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
});
