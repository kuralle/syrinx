import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PipelineBusImpl, Route, type PluginConfig, type RecordAssistantAudioPacket } from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import {
  VoiceSessionRecorder,
  validateVoiceSessionRecorderManifest,
  type RecorderPrivacyOptions,
  type VoiceSessionRecorderManifest,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function openRecorder(config: PluginConfig = {}, privacy: RecorderPrivacyOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "syrinx-recorder-"));
  tempDirs.push(dir);
  const bus = new PipelineBusImpl();
  const recorder = new VoiceSessionRecorder(privacy);
  await recorder.initialize(bus, { output_dir: dir, ...config });
  const read = (file: string): Promise<Buffer> => readFile(join(dir, file));
  return {
    dir,
    bus,
    recorder,
    read,
    manifest: async () => JSON.parse((await read("manifest.json")).toString("utf8")) as VoiceSessionRecorderManifest,
    pushUser: (audio: Uint8Array, contextId = "turn-1") => pushPacket(bus, "record.user_audio", contextId, { audio }),
    pushAssistant: (audio: Uint8Array, sampleRateHz = 16000) =>
      pushPacket(bus, "record.assistant_audio", "turn-1", { audio, sampleRateHz, truncate: false }),
  };
}

async function openRunningRecorder(config: PluginConfig = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const session = await openRecorder(config);
  const started = session.bus.start();
  const settle = async (): Promise<void> => {
    await vi.runOnlyPendingTimersAsync();
    await Promise.resolve();
  };
  const closeRecorder = async (): Promise<void> => {
    const closing = session.recorder.close();
    await vi.runOnlyPendingTimersAsync();
    await closing;
  };
  const stopBus = async (): Promise<void> => {
    session.bus.stop();
    await started;
  };
  return {
    ...session,
    settle,
    closeRecorder,
    stopBus,
    truncate: () =>
      session.bus.push(Route.Critical, {
        kind: "record.assistant_audio",
        contextId: "turn-1",
        timestampMs: Date.now(),
        audio: bytes(0),
        truncate: true,
      } satisfies RecordAssistantAudioPacket),
    finish: async (): Promise<void> => {
      await settle();
      await stopBus();
      await closeRecorder();
    },
  };
}

const bytes = (length: number, value = 0): Uint8Array => new Uint8Array(length).fill(value);

const track = (...parts: Array<[length: number, value: number]>): Buffer =>
  Buffer.concat(parts.map(([length, value]) => Buffer.alloc(length, value)));

describe("VoiceSessionRecorder", () => {
  it("records bus packets as JSONL without embedding raw audio bytes", async () => {
    const { bus, recorder, read, pushUser } = await openRecorder();
    pushUser(new Uint8Array([1, 2, 3, 4]));
    pushPacket(bus, "interrupt.tts", "turn-1");
    await recorder.close();

    const lines = (await read("events.jsonl")).toString("utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({
        route: "Media",
        kind: "record.user_audio",
        context_id: "turn-1",
        packet: expect.objectContaining({ audio: { type: "Uint8Array", byteLength: 4 } }),
      }),
      expect.objectContaining({ route: "Critical", kind: "interrupt.tts" }),
    ]);
  });

  async function recordedEvents(privacy: RecorderPrivacyOptions): Promise<string> {
    const { bus, recorder, read } = await openRecorder({}, privacy);
    pushPacket(bus, "dtmf.received", "turn-1", { digit: "7", rawDigit: "7", provider: "twilio" });
    pushPacket(bus, "dtmf.send", "turn-1", { digits: "4242" });
    pushPacket(bus, "stt.result", "turn-1", { text: "My card is on file.", confidence: 1 });
    pushPacket(bus, "llm.tool_call", "turn-1", { toolId: "c1", toolName: "find_card", toolArgs: {} });
    await recorder.close();
    return (await read("events.jsonl")).toString("utf8");
  }

  it("hides the keys that the caller and the agent press", async () => {
    const events = await recordedEvents({});
    expect(events).toContain("dtmf.received");
    for (const digits of ['"7"', "4242"]) {
      expect(events).not.toContain(digits);
      expect(await recordedEvents({ recordKeypadDigits: true })).toContain(digits);
    }
  });

  it("writes only what the redact function returns", async () => {
    const events = await recordedEvents({
      redact: (packet) => {
        if (packet.kind === "llm.tool_call") return null;
        return packet.kind === "stt.result" ? { ...packet, text: "[hidden]" } : packet;
      },
    });
    expect(events).toContain('"text":"[hidden]"');
    for (const hidden of ["on file", "find_card", "4242"]) expect(events).not.toContain(hidden);
  });

  it("writes nothing for a packet whose redaction fails, and says so on close", async () => {
    const { bus, recorder, read } = await openRecorder({}, {
      redact: () => {
        throw new Error("redaction failed");
      },
    });
    pushPacket(bus, "stt.result", "turn-1", { text: "My card is on file.", confidence: 1 });
    await expect(recorder.close()).rejects.toThrow("redaction failed");
    expect((await read("events.jsonl")).toString("utf8")).toBe("");
  });

  it("flushes user and assistant audio files on close", async () => {
    const r = await openRunningRecorder();
    r.pushUser(new Uint8Array([1, 2, 3, 4]));
    r.pushAssistant(new Uint8Array([5, 6, 7, 8]), 24000);
    await r.finish();

    expect(await r.read("user_audio.pcm")).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(await r.read("assistant_audio.pcm")).toEqual(Buffer.from([5, 6, 7, 8]));
    const pcm = { encoding: "pcm_s16le", channels: 1, byteLength: 4, chunks: 1 };
    expect(await r.manifest()).toMatchObject({
      schemaVersion: 1,
      files: {
        eventsPath: join(r.dir, "events.jsonl"),
        userAudioPath: join(r.dir, "user_audio.pcm"),
        assistantAudioPath: join(r.dir, "assistant_audio.pcm"),
        manifestPath: join(r.dir, "manifest.json"),
      },
      audio: {
        user: { ...pcm, sampleRateHz: 16000 },
        assistant: { ...pcm, sampleRateHz: 24000, truncations: 0 },
      },
      events: { packets: 2, byteLength: (await r.read("events.jsonl")).byteLength },
    });
  });

  it.each<[string, Array<Partial<RecordAssistantAudioPacket>>, string]>([
    [
      "odd-byte PCM16 audio before writing misleading recorder artifacts",
      [{ audio: bytes(3, 1), sampleRateHz: 16000 }],
      "record.assistant_audio audio must contain an even number of PCM16 bytes",
    ],
    [
      "assistant audio without source sample-rate metadata",
      [{ audio: bytes(4, 1) }],
      "record.assistant_audio sampleRateHz must be a positive integer",
    ],
    [
      "mixed assistant sample rates inside one recorder session",
      [{ audio: bytes(320), sampleRateHz: 16000 }, { audio: bytes(480), sampleRateHz: 24000 }],
      "record.assistant_audio sampleRateHz changed within recorder session: 16000 -> 24000",
    ],
  ])("rejects %s", async (_name, packets, message) => {
    const { bus, recorder } = await openRecorder();
    packets.forEach((fields, i) => {
      pushPacket(bus, "record.assistant_audio", `turn-${i + 1}`, { ...fields, truncate: false });
    });
    await expect(recorder.close()).rejects.toThrow(message);
  });

  it("uses assistant recording sample-rate metadata for manifest duration", async () => {
    const r = await openRunningRecorder();
    r.pushAssistant(bytes(3200));
    await r.finish();
    expect((await r.manifest()).audio.assistant).toMatchObject({
      sampleRateHz: 16000,
      byteLength: 3200,
      durationMs: 100,
      chunks: 1,
    });
  });

  it("truncates queued assistant audio at the wall-clock playback position", async () => {
    const r = await openRunningRecorder({ assistant_sample_rate_hz: 16000 });
    for (const value of [0xa1, 0xa2, 0xa3]) r.pushAssistant(bytes(320, value));
    await r.settle();
    vi.setSystemTime(10);
    r.truncate();
    await r.finish();

    expect(await r.read("assistant_audio.pcm")).toEqual(track([320, 0xa1]));
    expect((await r.manifest()).audio.assistant).toMatchObject({
      sampleRateHz: 16000,
      byteLength: 320,
      durationMs: 10,
      chunks: 1,
      truncations: 1,
    });
  });

  it("retains terminal playback truncation when main dispatch is blocked during shutdown", async () => {
    const r = await openRunningRecorder({ assistant_sample_rate_hz: 16000 });
    let releaseMain: () => void = () => undefined;
    const mainReleased = new Promise<void>((resolve) => {
      releaseMain = resolve;
    });
    const mainBlocked = new Promise<void>((resolve) => {
      r.bus.on(
        "record.assistant_audio",
        async (pkt) => {
          if ((pkt as RecordAssistantAudioPacket).truncate) return;
          resolve();
          await mainReleased;
        },
        { serial: true },
      );
    });
    for (const value of [0xa1, 0xa2, 0xa3]) r.pushAssistant(bytes(320, value));
    await mainBlocked;

    vi.setSystemTime(10);
    r.truncate();
    await Promise.resolve();
    await r.closeRecorder();
    releaseMain();
    await r.stopBus();

    expect(await r.read("assistant_audio.pcm")).toEqual(track([320, 0xa1]));
    expect((await r.manifest()).audio.assistant).toMatchObject({ byteLength: 320, durationMs: 10, truncations: 1 });
  });

  it("re-anchors the assistant track to its real playout-start from tts.playout_progress", async () => {
    const r = await openRunningRecorder({ assistant_sample_rate_hz: 16000 });
    r.pushAssistant(bytes(320, 0xa1));
    await r.settle();
    pushPacket(r.bus, "tts.playout_progress", "turn-1", { playedOutMs: 0, complete: false }, 1000);
    await r.finish();
    expect(await r.read("assistant_audio.pcm")).toEqual(track([32000, 0], [320, 0xa1]));
  });

  it("lays a multi-chunk assistant turn contiguously from its playout-start", async () => {
    const r = await openRunningRecorder({ assistant_sample_rate_hz: 16000 });
    r.pushAssistant(bytes(320, 0xa1));
    await r.settle();
    vi.setSystemTime(1000);
    r.pushAssistant(bytes(320, 0xb2));
    await r.settle();
    pushPacket(r.bus, "tts.playout_progress", "turn-1", { playedOutMs: 0, complete: true }, 1000);
    await r.finish();
    expect(await r.read("assistant_audio.pcm")).toEqual(track([32000, 0], [320, 0xa1], [320, 0xb2]));
  });

  it("anchors a single-packet assistant turn at its wall-clock position, not offset 0", async () => {
    const r = await openRunningRecorder({ assistant_sample_rate_hz: 16000 });
    vi.setSystemTime(500);
    r.pushAssistant(bytes(320, 0xa1));
    await r.finish();
    expect(await r.read("assistant_audio.pcm")).toEqual(track([16000, 0], [320, 0xa1]));
  });

  it("keeps the persisted user track contiguous and applies wall-clock gaps only in conversation.wav", async () => {
    const r = await openRunningRecorder({ user_sample_rate_hz: 16000 });
    r.pushUser(bytes(320, 0x11));
    await r.settle();
    vi.setSystemTime(100);
    r.pushUser(bytes(320, 0x22), "turn-2");
    await r.finish();

    expect(await r.read("user_audio.pcm")).toEqual(track([320, 0x11], [320, 0x22]));
    const data = (await r.read("conversation.wav")).subarray(44);
    const left = Buffer.from(data.filter((_byte, i) => i % 4 < 2));
    expect(left).toEqual(track([320, 0x11], [2880, 0], [320, 0x22]));
  });

  it("writes stereo conversation.wav with user on L and assistant on R", async () => {
    const r = await openRunningRecorder({ user_sample_rate_hz: 16000, assistant_sample_rate_hz: 16000 });
    r.pushUser(new Uint8Array(new Int16Array(4).fill(0x0100).buffer));
    r.pushAssistant(new Uint8Array(new Int16Array(4).fill(0x0200).buffer));
    await r.finish();

    const wav = await r.read("conversation.wav");
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.byteLength).toBe(60);
    expect([44, 46, 48, 50].map((offset) => wav.readInt16LE(offset))).toEqual([0x0100, 0x0200, 0x0100, 0x0200]);
  });

  it("resamples assistant audio from 24kHz to user rate when rates differ", async () => {
    const r = await openRunningRecorder({ user_sample_rate_hz: 16000, assistant_sample_rate_hz: 24000 });
    r.pushUser(bytes(320));
    r.pushAssistant(bytes(480), 24000);
    await r.finish();

    const wav = await r.read("conversation.wav");
    expect(wav.byteLength).toBe(44 + 640);
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(24)).toBe(16000);
  });

  it("includes conversation entry in manifest and validates it", async () => {
    const r = await openRunningRecorder({ user_sample_rate_hz: 16000, assistant_sample_rate_hz: 16000 });
    r.pushUser(bytes(3200));
    r.pushAssistant(bytes(3200));
    await r.finish();

    const manifest = await r.manifest();
    expect(manifest.audio.conversation).toMatchObject({
      path: join(r.dir, "conversation.wav"),
      channels: 2,
      encoding: "pcm_s16le",
      sampleRateHz: 16000,
      byteLength: 6400,
      durationMs: 100,
    });
    expect(validateVoiceSessionRecorderManifest(manifest)).toStrictEqual([]);
  });
});

describe("validateVoiceSessionRecorderManifest", () => {
  const directory = "/tmp/session-1";
  const pcm = {
    sampleRateHz: 16000,
    encoding: "pcm_s16le",
    channels: 1,
    byteLength: 3200,
    durationMs: 100,
    chunks: 1,
  } as const;
  const manifest: VoiceSessionRecorderManifest = {
    schemaVersion: 1,
    sessionId: "session-1",
    startedAtMs: 1000,
    closedAtMs: 2000,
    files: {
      directory,
      eventsPath: `${directory}/events.jsonl`,
      userAudioPath: `${directory}/user_audio.pcm`,
      assistantAudioPath: `${directory}/assistant_audio.pcm`,
      manifestPath: `${directory}/manifest.json`,
    },
    audio: {
      user: { ...pcm, path: `${directory}/user_audio.pcm` },
      assistant: { ...pcm, path: `${directory}/assistant_audio.pcm`, truncations: 0 },
    },
    events: { path: `${directory}/events.jsonl`, packets: 4, byteLength: 256 },
  };

  it("accepts a consistent manifest", () => {
    expect(validateVoiceSessionRecorderManifest(manifest)).toStrictEqual([]);
  });

  it.each([
    [
      "duration evidence",
      "assistant",
      { durationMs: 1 },
      "audio.assistant.durationMs 1 did not match 100 from byte count/sample rate",
    ],
    ["path evidence", "user", { path: "/tmp/other-user-audio.pcm" }, "audio.user.path must match files.userAudioPath"],
    [
      "PCM byte accounting",
      "user",
      { byteLength: 3, durationMs: 0 },
      "audio.user.byteLength must contain an even number of PCM16 bytes",
    ],
  ] as const)("rejects invalid %s", (_name, side, override, message) => {
    const audio = { ...manifest.audio, [side]: { ...manifest.audio[side], ...override } };
    expect(validateVoiceSessionRecorderManifest({ ...manifest, audio })).toContain(message);
  });

  it("reports malformed recorder manifests without throwing", () => {
    expect(validateVoiceSessionRecorderManifest(null)).toStrictEqual(["manifest must be an object"]);
    expect(validateVoiceSessionRecorderManifest({ schemaVersion: 1 })).toEqual(expect.arrayContaining([
      "files must be an object",
      "audio must be an object",
      "events must be an object",
    ]));
  });
});
