import { describe, expect, it } from "vitest";
import { R2EdgeRecorder } from "./r2-recorder.js";

type PutOptions = Record<string, unknown> | undefined;

interface MpuRec {
  key: string;
  parts: { partNumber: number; size: number }[];
  first?: Uint8Array;
  completed: boolean;
  aborted: boolean;
}

function fakeBucket() {
  const puts = new Map<string, Uint8Array | string>();
  const putOpts: PutOptions[] = [];
  const createOpts: PutOptions[] = [];
  const mpus: MpuRec[] = [];

  const handle = (uploadId: string) => {
    const rec = mpus[Number(uploadId)]!;
    return {
      key: rec.key,
      uploadId,
      async uploadPart(partNumber: number, value: Uint8Array) {
        rec.parts.push({ partNumber, size: value.byteLength });
        if (partNumber === 1) rec.first = value.slice();
        return { partNumber, etag: `etag-${partNumber}` };
      },
      async complete() {
        rec.completed = true;
        return { key: rec.key };
      },
      async abort() {
        rec.aborted = true;
      },
    };
  };

  const bucket = {
    async put(key: string, body: Uint8Array | string, opts?: Record<string, unknown>) {
      puts.set(key, body.slice());
      putOpts.push(opts);
      return {};
    },
    async createMultipartUpload(key: string, opts?: Record<string, unknown>) {
      createOpts.push(opts);
      mpus.push({ key, parts: [], completed: false, aborted: false });
      return handle(String(mpus.length - 1));
    },
    resumeMultipartUpload: (_key: string, uploadId: string) => handle(uploadId),
  } as unknown as R2Bucket;

  return { bucket, puts, mpus, putOpts, createOpts };
}

interface StreamManifest {
  byteLength: number;
  durationMs: number;
  truncated: boolean;
  clockSkewed?: boolean;
}

interface Manifest {
  user: StreamManifest;
  assistant: StreamManifest;
  conversation: { channels: number; omitted: boolean; durationMs: number };
}

type RecorderOptions = ConstructorParameters<typeof R2EdgeRecorder>[0];

function openRecorder(options: Partial<RecorderOptions> = {}) {
  const r2 = fakeBucket();
  const recorder = new R2EdgeRecorder({ bucket: r2.bucket, sessionId: "s1", startedAtMs: 0, now: () => 0, ...options });
  return {
    ...r2,
    recorder,
    user: (bytes: number) => recorder.onUserAudio("c", new Uint8Array(bytes), 16000),
    finalize: (closedAtMs: number) => recorder.finalize({ sessionId: "s1", closedAtMs }),
    wav: (name: string) => [...r2.puts].find(([key]) => key.endsWith(name))?.[1] as Uint8Array | undefined,
    manifest: () => JSON.parse([...r2.puts].find(([key]) => key.endsWith("manifest.json"))![1] as string) as Manifest,
  };
}

const MIB = 1024 * 1024;
const viewOf = (wav: Uint8Array) => new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
const wavChannels = (wav: Uint8Array) => viewOf(wav).getUint16(22, true);

describe("R2EdgeRecorder", () => {
  it("writes a stereo conversation.wav plus user/assistant stems and manifest", async () => {
    const r = openRecorder({ startedAtMs: 1000, now: () => 1000 });
    r.user(640);
    r.recorder.onAssistantAudio("c", new Uint8Array(320), 24000);
    await r.finalize(2000);

    expect([...r.puts.keys()].sort()).toEqual([
      "recordings/s1/1000/assistant.wav",
      "recordings/s1/1000/conversation.wav",
      "recordings/s1/1000/manifest.json",
      "recordings/s1/1000/user.wav",
    ]);
    const conversation = r.wav("conversation.wav")!;
    expect(new TextDecoder().decode(conversation.subarray(0, 4))).toBe("RIFF");
    expect(wavChannels(conversation)).toBe(2);
    expect(wavChannels(r.wav("user.wav")!)).toBe(1);
    expect(r.manifest().conversation).toMatchObject({ channels: 2, omitted: false });
  });

  it("time-aligns the assistant after the user instead of stacking at 0", async () => {
    let now = 0;
    const r = openRecorder({ now: () => now });
    r.user(640);
    now = 1000;
    r.recorder.onAssistantAudio("c", new Uint8Array(320), 16000);
    await r.finalize(1100);

    expect(r.manifest().assistant.durationMs).toBe(1010);
    expect(r.manifest().conversation.durationMs).toBe(1010);
  });

  it("does not write anything when no audio was captured", async () => {
    const r = openRecorder({ now: undefined });
    await r.finalize(2);
    expect(r.puts.size).toBe(0);
  });

  it("flags truncation past the per-stream cap instead of buffering unbounded", async () => {
    const r = openRecorder({ maxBytesPerStream: 1000 });
    r.user(800);
    r.user(800);
    await r.finalize(2);
    expect(r.manifest().user).toMatchObject({ byteLength: 800, truncated: true });
  });

  it("streams a long, mostly-silent call to R2 in bounded parts instead of one giant buffer", async () => {
    let now = 0;
    const r = openRecorder({ now: () => now });
    r.user(320);
    now = 20 * 60 * 1000;
    r.user(320);
    await r.finalize(now + 100);

    const expectedDataBytes = 20 * 60 * 16000 * 2 + 320;
    const userMpu = r.mpus.find((m) => m.key === "recordings/s1/0/user.wav")!;
    expect(userMpu).toBeDefined();
    expect(userMpu.parts.length).toBeGreaterThan(1);
    expect(userMpu.completed).toBe(true);
    const byNumber = [...userMpu.parts].sort((a, b) => a.partNumber - b.partNumber);
    for (const part of byNumber.slice(0, -1)) expect(part.size).toBeGreaterThanOrEqual(5 * MIB);

    expect(viewOf(userMpu.first!).getUint32(40, true)).toBe(expectedDataBytes);
    expect(userMpu.parts.reduce((total, part) => total + part.size, 0)).toBe(44 + expectedDataBytes);

    expect(r.manifest().user).toMatchObject({
      byteLength: expectedDataBytes,
      durationMs: Math.round((expectedDataBytes / 2 / 16000) * 1000),
      truncated: false,
    });
    expect(r.manifest().conversation.omitted).toBe(true);
    expect(r.wav("conversation.wav")).toBeUndefined();
  });

  it("aborts an open multipart when finalize fails, instead of leaking it", async () => {
    const r2 = fakeBucket();
    const put = async () => {
      throw new Error("bucket unavailable");
    };
    const r = openRecorder({ bucket: { ...r2.bucket, put } as unknown as R2Bucket });
    for (let i = 0; i < 8; i += 1) r.user(MIB);

    await expect(r.finalize(1000)).rejects.toThrow(/bucket unavailable/);
    expect(r2.mpus.length).toBeGreaterThan(0);
    expect(r2.mpus.every((m) => m.aborted || m.completed)).toBe(true);
  });

  it("passes the storage class through when set, and omits it when not", async () => {
    const withClass = openRecorder({ storageClass: "InfrequentAccess" });
    withClass.user(320);
    await withClass.finalize(1);
    expect(withClass.putOpts.some((o) => o?.["storageClass"] === "InfrequentAccess")).toBe(true);

    const without = openRecorder();
    without.user(320);
    await without.finalize(1);
    expect(without.putOpts.some((o) => o && "storageClass" in o)).toBe(false);
  });

  it("sets the storage class at multipart create, not only on plain puts", async () => {
    const r = openRecorder({ storageClass: "InfrequentAccess" });
    for (let i = 0; i < 7; i += 1) r.user(MIB);
    await r.finalize(1);
    expect(r.createOpts.length).toBeGreaterThan(0);
    expect(r.createOpts.every((o) => o?.["storageClass"] === "InfrequentAccess")).toBe(true);
  });

  it("caps an absurd wall-clock gap instead of allocating it", async () => {
    const r = openRecorder({ now: () => 1_700_000_000_000 });
    r.user(320);
    await r.finalize(1_700_000_000_100);
    expect(r.manifest().user.clockSkewed).toBe(true);
  });
});
