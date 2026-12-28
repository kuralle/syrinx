import { describe, expect, it } from "vitest";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "./audio/pcm.js";
import { collectPackets, pushPacket } from "./testing.js";
import { settle } from "./test-helpers.js";
import { VoiceAgentSession } from "./voice-agent-session.js";

const RATE_HZ = 16_000;
const FRAME = 320;
const FRAME_MS = 20;
const REPORT_EVERY_MS = 200;
const REPLY_MS = 5_000;
const ECHO_DELAY_MS = 180;
const SYLLABLES_PER_PHRASE = 7;
const PHRASE_PAUSE = 0.3 * RATE_HZ;

function speech(durationMs: number, seed: number): Int16Array {
  let state = seed;
  const random = (): number => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
  const samples = new Int16Array((durationMs * RATE_HZ) / 1_000);
  for (let start = 0, length = 0, spoken = 1; start < samples.length; start += length, spoken += 1) {
    length = Math.round((0.08 + random() * 0.17) * RATE_HZ);
    if (spoken % SYLLABLES_PER_PHRASE === 0) start += PHRASE_PAUSE;
    const tones = [150 + random() * 600, 800 + random() * 900, 1_800 + random() * 1_400];
    const loudness = tones.map(() => random() * 5_000);
    for (let i = start; i < Math.min(start + length, samples.length); i += 1) {
      const swell = Math.sin((Math.PI * (i - start)) / length);
      samples[i] = tones.reduce((sum, hz, k) => sum + loudness[k]! * swell * Math.sin((2 * Math.PI * hz * i) / RATE_HZ), 0);
    }
  }
  return samples;
}

function mix(length: number, ...parts: Array<{ sound: Int16Array; atMs: number; gain?: number }>): Int16Array {
  const mixed = new Int16Array(length);
  for (const { sound, atMs, gain = 1 } of parts) {
    const offset = (atMs * RATE_HZ) / 1_000;
    sound.forEach((sample, i) => {
      if (offset + i < length) mixed[offset + i]! += sample * gain;
    });
  }
  return mixed;
}

const loudMs = (sound: Int16Array): number =>
  (Array.from({ length: Math.floor(sound.length / 160) }, (_, i) => sound.subarray(i * 160, (i + 1) * 160)).filter((hop) =>
    hop.some((sample) => Math.abs(sample) > 200),
  ).length *
    160_000) /
  RATE_HZ;

interface CallOptions {
  readonly echoSuppression?: boolean;
  readonly arrivesAtMs?: (sentAtMs: number) => number;
  readonly reportedAsPlayedMs?: (playedOutMs: number) => number;
}

async function heardDuringReply(
  microphone: (reply: Int16Array) => Int16Array,
  { echoSuppression = true, arrivesAtMs = (ms) => ms, reportedAsPlayedMs = (ms) => ms }: CallOptions = {},
): Promise<Int16Array> {
  const session = new VoiceAgentSession({ plugins: {}, echoSuppression });
  await session.start();
  const toRecognizer = collectPackets(session.bus, "stt.audio");
  const reply = speech(REPLY_MS, 11);
  const now = Date.now();
  pushPacket(session.bus, "tts.audio", "reply", { audio: pcm16SamplesToBytes(reply), sampleRateHz: RATE_HZ });
  await settle();
  const sound = microphone(reply);
  for (let i = 0; i + FRAME <= sound.length; i += FRAME) {
    const playedOutMs = (i * 1_000) / RATE_HZ;
    const arrivedAtMs = now + arrivesAtMs(playedOutMs + FRAME_MS);
    if (playedOutMs % REPORT_EVERY_MS === 0 && playedOutMs < REPLY_MS) {
      pushPacket(session.bus, "tts.playout_progress", "reply", { playedOutMs: reportedAsPlayedMs(playedOutMs), complete: false }, arrivedAtMs);
    }
    const audio = pcm16SamplesToBytes(sound.slice(i, i + FRAME));
    pushPacket(session.bus, "user.audio_received", "caller", { audio, sampleRateHz: RATE_HZ }, arrivedAtMs);
  }
  await settle(20);
  await session.close();
  const frames = toRecognizer.map(({ audio }) => pcm16BytesToSamples(audio));
  const heard = new Int16Array(frames.reduce((length, frame) => length + frame.length, 0));
  frames.reduce((offset, frame) => (heard.set(frame, offset), offset + frame.length), 0);
  return heard;
}

const LENGTH = (6_500 * RATE_HZ) / 1_000;

describe("echo suppression", () => {
  it("keeps the agent's own voice, coming back through the caller's speakers, from the recognizer", async () => {
    const echo = (reply: Int16Array): Int16Array => mix(LENGTH, { sound: reply, atMs: ECHO_DELAY_MS, gain: 0.2 });

    expect(loudMs(await heardDuringReply(echo, { echoSuppression: false }))).toBeGreaterThan(2_000);
    expect(loudMs(await heardDuringReply(echo))).toBe(0);
  });

  it("still knows the agent's voice when the network stalls and then delivers everything at once", async () => {
    const stalls = [[600, 1_100], [1_800, 2_400]] as const;
    const heard = await heardDuringReply((reply) => mix(LENGTH, { sound: reply, atMs: ECHO_DELAY_MS, gain: 0.2 }), {
      arrivesAtMs: (sentAtMs) => stalls.find(([from, to]) => sentAtMs >= from && sentAtMs < to)?.[1] ?? sentAtMs,
    });

    expect(loudMs(heard)).toBe(0);
  });

  it("learns the agent's voice again after the caller turns the speakers up", async () => {
    const turnedUp = 1.2 * RATE_HZ;
    const heard = await heardDuringReply((reply) =>
      mix(
        LENGTH,
        { sound: reply.slice(0, turnedUp), atMs: ECHO_DELAY_MS, gain: 0.05 },
        { sound: reply.slice(turnedUp), atMs: ECHO_DELAY_MS + 1_200, gain: 0.4 },
      ),
    );

    expect(loudMs(heard.slice(-3.5 * RATE_HZ))).toBe(0);
  });

  it("still knows the agent's voice when one playback report is wrong", async () => {
    const heard = await heardDuringReply((reply) => mix(LENGTH, { sound: reply, atMs: ECHO_DELAY_MS, gain: 0.2 }), {
      reportedAsPlayedMs: (playedOutMs) => (playedOutMs === 1_600 ? 1_450 : playedOutMs),
    });

    expect(loudMs(heard)).toBe(0);
  });

  it.each([21, 34, 55, 89, 144])("passes caller %i on without delay once the agent has been speaking and left no echo", async (voice) => {
    const sound = mix(LENGTH, { sound: speech(400, voice), atMs: 3_600 });

    expect(await heardDuringReply(() => sound)).toEqual(sound);
  });

  it("lets a caller through who talks over the agent, from their first sound", async () => {
    const caller = speech(1_200, 99);
    const heard = await heardDuringReply((reply) =>
      mix(LENGTH, { sound: reply, atMs: ECHO_DELAY_MS, gain: 0.1 }, { sound: caller, atMs: 1_500 }),
    );

    expect(loudMs(heard)).toBeGreaterThan(loudMs(caller) * 0.9);
  });

  it("lets a short answer through while the agent is still speaking, without any echo", async () => {
    const yes = speech(300, 5);
    const heard = await heardDuringReply(() => mix(LENGTH, { sound: yes, atMs: 1_500 }));

    expect(loudMs(heard)).toBeGreaterThan(loudMs(yes) * 0.9);
  });

  it("does not touch the caller's sound after the agent has finished", async () => {
    const caller = speech(500, 7);
    const heard = await heardDuringReply(() => mix(LENGTH, { sound: caller, atMs: 5_800 }));

    expect(heard).toEqual(mix(LENGTH, { sound: caller, atMs: 5_800 }));
  });
});
