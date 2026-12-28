import { afterEach, describe, expect, it } from "vitest";
import { StreamingPcm16Resampler, pcm16BytesToSamples, pcm16SamplesToBytes } from "./audio/index.js";
import { PipelineBusImpl, type PipelineBus } from "./pipeline-bus.js";
import type { VoicePlugin } from "./plugin-contract.js";
import { ToneListener, ToneStt, ToneTts, collectPackets, pushPacket, speakTones } from "./testing.js";
import { VoiceAgentSession } from "./voice-agent-session.js";

const RATE_HZ = 16_000;
const FRAME_SAMPLES = 320;
const SENTENCE = "Please move order 48213 to Friday morning, if the driver can still make it.";
const WORLD = "ආයුබෝවන්, ඔබට කොහොමද? வணக்கம் நண்பரே. 東京は今日も晴れです 👩‍👩‍👧 café";

function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function rms(pcm: Int16Array): number {
  return Math.sqrt(pcm.reduce((sum, sample) => sum + sample * sample, 0) / pcm.length);
}

function joined(...parts: Int16Array[]): Int16Array {
  return Int16Array.from(parts.flatMap((part) => [...part]));
}

function silence(ms: number): Int16Array {
  return new Int16Array((RATE_HZ * ms) / 1000);
}

function amplified(pcm: Int16Array, db: number): Int16Array {
  return pcm.map((sample) => Math.max(-32768, Math.min(32767, sample * 10 ** (db / 20))));
}

function withNoise(pcm: Int16Array, dbBelow: number): Int16Array {
  const random = randomNumbers(7);
  const widest = rms(pcm) * 10 ** (-dbBelow / 20) * Math.sqrt(3);
  return pcm.map((sample) => sample + (2 * random() - 1) * widest);
}

function overThePhone(pcm: Int16Array): Int16Array {
  const down = new StreamingPcm16Resampler(RATE_HZ, 8000);
  const up = new StreamingPcm16Resampler(8000, RATE_HZ);
  const heard: Int16Array[] = [];
  for (let start = 0; start < pcm.length; start += FRAME_SAMPLES) {
    const mulaw = down.toMuLaw(pcm16SamplesToBytes(pcm.slice(start, start + FRAME_SAMPLES)));
    heard.push(pcm16BytesToSamples(up.fromMuLaw(mulaw)));
  }
  down.close();
  up.close();
  return joined(...heard);
}

function heardIn(pcm: Int16Array, chunkSamples = FRAME_SAMPLES, rateHz = RATE_HZ): string {
  const listener = new ToneListener(rateHz);
  let words = "";
  for (let start = 0; start < pcm.length; start += chunkSamples) {
    words += listener.push(pcm.subarray(start, start + chunkSamples));
  }
  return words;
}

describe("words spoken as tones", () => {
  it.each([8000, 16_000, 22_050, 24_000, 44_100, 48_000])("are heard exactly at %i Hz", (rateHz) => {
    expect(heardIn(speakTones(WORLD, rateHz), rateHz / 50, rateHz)).toBe(WORLD);
  });

  it.each([1, 7, 160, 333, 4001, 1_000_000])("survive a phone line heard %i samples at a time", (chunkSamples) => {
    expect(heardIn(overThePhone(speakTones(WORLD, RATE_HZ)), chunkSamples)).toBe(WORLD);
  });

  it.each([0, 1.0625, 9.5, 503.3125])("are found after %d ms of silence", (ms) => {
    expect(heardIn(overThePhone(joined(silence(ms), speakTones(SENTENCE, RATE_HZ), silence(200))))).toBe(SENTENCE);
  });

  it.each([-12, 12])("survive a level change of %i dB", (db) => {
    expect(heardIn(overThePhone(amplified(speakTones(SENTENCE, RATE_HZ), db)))).toBe(SENTENCE);
  });

  it("survive office noise 20 dB below them", () => {
    expect(heardIn(overThePhone(withNoise(speakTones(SENTENCE, RATE_HZ), 20)))).toBe(SENTENCE);
  });

  it("take about as long as a person takes to say them", () => {
    const seconds = speakTones(SENTENCE, RATE_HZ).length / RATE_HZ;
    expect(SENTENCE.length / seconds).toBeGreaterThan(12);
    expect(SENTENCE.length / seconds).toBeLessThan(18);
  });

  it("are as loud as speech", () => {
    expect(rms(speakTones(SENTENCE, RATE_HZ)) / 32768).toBeGreaterThan(0.1);
  });

  it("cannot be spoken below the telephone sample rate", () => {
    expect(() => speakTones("hello", 6000)).toThrow("at least 8000 Hz");
  });
});

describe("damaged speech", () => {
  const spoken = overThePhone(speakTones(SENTENCE, RATE_HZ));
  const spokenWords = SENTENCE.split(" ");

  it.each([
    ["a lost frame", (frame: Int16Array) => frame.fill(0)],
    ["a frame of loud noise", (frame: Int16Array, random: () => number) => frame.forEach((_, i) => (frame[i] = (random() - 0.5) * 40_000))],
    ["a repeat of the frame before", (frame: Int16Array, _random: () => number, before: Int16Array) => frame.set(before)],
  ])("with %s loses at most two words and never invents one", (_name, damage) => {
    const random = randomNumbers(42);
    for (let trial = 0; trial < 60; trial += 1) {
      const pcm = spoken.slice();
      const start = FRAME_SAMPLES + Math.floor(random() * (pcm.length - 2 * FRAME_SAMPLES));
      damage(pcm.subarray(start, start + FRAME_SAMPLES), random, spoken.slice(start - FRAME_SAMPLES, start));

      const heard = heardIn(pcm).trim().split(" ");
      expect(spokenWords).toEqual(expect.arrayContaining(heard));
      expect(heard.length).toBeGreaterThanOrEqual(spokenWords.length - 2);
    }
  });

  it("is not heard in noise without words", () => {
    expect(heardIn(withNoise(new Int16Array(RATE_HZ * 5).fill(3000), 0))).toBe("");
  });
});

describe("tone plugins on a bus", () => {
  async function withPlugin(
    plugin: VoicePlugin,
    config: Record<string, unknown>,
    use: (bus: PipelineBus) => Promise<void>,
  ): Promise<void> {
    const bus = new PipelineBusImpl();
    await plugin.initialize(bus, config);
    const running = bus.start();
    await use(bus);
    await plugin.close();
    bus.stop();
    await running;
  }

  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it("speech stops at once when it is interrupted, and never reports an end", async () => {
    await withPlugin(new ToneTts(), {}, async (bus) => {
      const audio = collectPackets(bus, "tts.audio");
      const ends = collectPackets(bus, "tts.end");
      pushPacket(bus, "tts.text", "reply", { text: SENTENCE });
      pushPacket(bus, "tts.done", "reply");
      await pause(50);
      pushPacket(bus, "interrupt.tts", "reply");
      await pause(5);
      const spokenBeforeInterrupt = audio.length;
      await pause(100);

      expect(spokenBeforeInterrupt).toBeGreaterThan(0);
      expect(audio).toHaveLength(spokenBeforeInterrupt);
      expect(ends).toEqual([]);
    });
  });

  it("recognition leaves the turn open when another component ends turns", async () => {
    const stt = new ToneStt();
    await withPlugin(stt, stt.endpointingCapability.disableConfig, async (bus) => {
      const results = collectPackets(bus, "stt.result");
      const statuses = collectPackets(bus, "stt.finalize_status");
      const turnEnds = collectPackets(bus, "eos.turn_complete");
      pushPacket(bus, "stt.audio", "turn", { audio: pcm16SamplesToBytes(speakTones(SENTENCE, RATE_HZ)) });
      pushPacket(bus, "stt.finalize", "turn");
      await pause(20);

      expect(results.map(({ text }) => text)).toEqual([SENTENCE]);
      expect(statuses.map(({ status }) => status)).toEqual(["settled"]);
      expect(turnEnds).toEqual([]);
    });
  });
});

class RepeatingAgent implements VoicePlugin {
  async initialize(bus: PipelineBus): Promise<void> {
    bus.on("user.input", ({ contextId, text }) => {
      const reply = `You said this. ${text}`;
      pushPacket(bus, "llm.delta", contextId, { text: reply });
      pushPacket(bus, "llm.done", contextId, { text: reply });
    });
  }

  async close(): Promise<void> {}
}

describe("a call where both sides speak in tones", () => {
  const sessions: VoiceAgentSession[] = [];

  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.close()));
  });

  async function startCall(): Promise<{
    session: VoiceAgentSession;
    say: (contextId: string, text: string) => void;
    replyHeard: (contextId: string) => string;
  }> {
    const session = new VoiceAgentSession({ plugins: {}, endpointingOwner: "provider_stt" });
    session.registerPlugin("stt", new ToneStt());
    session.registerPlugin("bridge", new RepeatingAgent());
    session.registerPlugin("tts", new ToneTts());
    const replyAudio = collectPackets(session.bus, "tts.audio");
    sessions.push(session);
    await session.start();
    return {
      session,
      say: (contextId, text) => {
        const pcm = overThePhone(joined(speakTones(text, RATE_HZ), silence(400)));
        for (let start = 0; start < pcm.length; start += FRAME_SAMPLES) {
          pushPacket(session.bus, "user.audio_received", contextId, {
            audio: pcm16SamplesToBytes(pcm.slice(start, start + FRAME_SAMPLES)),
          });
        }
      },
      replyHeard: (contextId) =>
        heardIn(
          overThePhone(
            joined(...replyAudio.filter((packet) => packet.contextId === contextId).map(({ audio }) => pcm16BytesToSamples(audio))),
          ),
        ),
    };
  }

  function finished(session: VoiceAgentSession, contextId: string): Promise<void> {
    return new Promise((resolve) => {
      session.bus.on("tts.end", (packet) => {
        if (packet.contextId === contextId) resolve();
      });
    });
  }

  it("answers with the words the caller said", async () => {
    const { session, say, replyHeard } = await startCall();
    const answered = finished(session, "turn-1");
    say("turn-1", SENTENCE);
    await answered;
    expect(replyHeard("turn-1")).toBe(`You said this. ${SENTENCE}`);
  });

  it("stops talking when the caller interrupts, and answers the whole interruption", async () => {
    const { session, say, replyHeard } = await startCall();
    const talking = new Promise<void>((resolve) => {
      session.bus.on("tts.audio", () => resolve());
    });
    say("turn-1", `${SENTENCE} ${SENTENCE} ${SENTENCE}`);
    await talking;

    const answered = finished(session, "turn-2");
    say("turn-2", "No, stop, cancel the order.");
    await answered;

    expect(replyHeard("turn-1").length).toBeLessThan(SENTENCE.length);
    expect(replyHeard("turn-2")).toBe("You said this. No, stop, cancel the order.");
  });
});
