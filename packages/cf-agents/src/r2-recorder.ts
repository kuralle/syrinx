import type { EdgeRecorder } from "@kuralle-syrinx/server-websocket/edge";
import { concatBytes } from "@kuralle-syrinx/core";
import { pcm16BytesToSamples, pcm16SamplesToBytes, resamplePcm16, wavHeader } from "@kuralle-syrinx/core/audio";
import { interleaveStereoPcm16, pcm16ToWav } from "@kuralle-syrinx/recorder/wav";

export interface R2EdgeRecorderOptions {
  readonly bucket: R2Bucket;
  readonly sessionId: string;
  readonly startedAtMs: number;
  readonly keyPrefix?: string;
  readonly maxBytesPerStream?: number;
  readonly storageClass?: "Standard" | "InfrequentAccess";
  readonly now?: () => number;
}

const PART_SIZE_BYTES = 5 * 1024 * 1024;
const SILENCE_SLICE_BYTES = 64 * 1024;
const MAX_GAP_BYTES = 10 * 60 * 48_000 * 2;

class PartBuffer {
  #chunks: Uint8Array[] = [];
  #size = 0;

  push(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.#chunks.push(bytes);
    this.#size += bytes.byteLength;
  }

  get size(): number {
    return this.#size;
  }

  take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const head = this.#chunks[0]!;
      const need = n - filled;
      if (head.byteLength <= need) {
        out.set(head, filled);
        filled += head.byteLength;
        this.#chunks.shift();
      } else {
        out.set(head.subarray(0, need), filled);
        this.#chunks[0] = head.subarray(need);
        filled += need;
      }
    }
    this.#size -= n;
    return out;
  }

  drain(): Uint8Array {
    return this.take(this.#size);
  }
}

interface Stem {
  readonly key: string;
  readonly buf: PartBuffer;
  head: Uint8Array | null;
  multipart: boolean;
  uploadId: string | null;
  parts: R2UploadedPart[];
  partSeq: number;
  tail: Promise<void>;
  cursorBytes: number;
  dataBytes: number;
  sampleRateHz: number;
  truncated: boolean;
  clockSkewed?: boolean;
}

export class R2EdgeRecorder implements EdgeRecorder {
  readonly #prefix: string;
  readonly #user: Stem;
  readonly #assistant: Stem;
  readonly #maxBytes: number | undefined;
  readonly #now: () => number;
  #finalized = false;

  constructor(private readonly opts: R2EdgeRecorderOptions) {
    this.#prefix = `${opts.keyPrefix ?? "recordings"}/${opts.sessionId}/${opts.startedAtMs}`;
    this.#user = this.#emptyStem(`${this.#prefix}/user.wav`);
    this.#assistant = this.#emptyStem(`${this.#prefix}/assistant.wav`);
    this.#maxBytes = opts.maxBytesPerStream;
    this.#now = opts.now ?? Date.now;
  }

  onUserAudio(_contextId: string, audio: Uint8Array, sampleRateHz: number): void {
    this.#append(this.#user, audio, sampleRateHz);
  }

  onAssistantAudio(_contextId: string, audio: Uint8Array, sampleRateHz: number): void {
    this.#append(this.#assistant, audio, sampleRateHz);
  }

  async finalize(meta: { sessionId: string; closedAtMs: number }): Promise<void> {
    if (this.#finalized) return;
    this.#finalized = true;
    if (this.#user.dataBytes === 0 && this.#assistant.dataBytes === 0) return;
    try {
      await this.#finalizeInner(meta);
    } catch (err) {
      await this.#abortOpenUploads();
      throw err;
    }
  }

  async #abortOpenUploads(): Promise<void> {
    for (const stem of [this.#user, this.#assistant]) {
      if (!stem.multipart || stem.uploadId === null) continue;
      try {
        await this.opts.bucket.resumeMultipartUpload(stem.key, stem.uploadId).abort();
      } catch {
      }
    }
  }

  async #finalizeInner(meta: { sessionId: string; closedAtMs: number }): Promise<void> {

    const rate = this.#user.sampleRateHz;

    const userMono = await this.#closeStem(this.#user);
    const assistantMono = await this.#closeStem(this.#assistant);

    const conversation =
      userMono && assistantMono
        ? await this.#writeStereo(userMono, assistantMono, rate)
        : {
            path: `${this.#prefix}/conversation.wav`,
            sampleRateHz: rate,
            channels: 2 as const,
            encoding: "pcm_s16le" as const,
            byteLength: 0,
            durationMs: 0,
            omitted: true as const,
          };

    const manifest = {
      schemaVersion: 1 as const,
      sessionId: meta.sessionId,
      startedAtMs: this.opts.startedAtMs,
      closedAtMs: meta.closedAtMs,
      conversation,
      user: this.#describe(this.#user),
      assistant: this.#describe(this.#assistant),
    };

    await this.opts.bucket.put(`${this.#prefix}/manifest.json`, JSON.stringify(manifest, null, 2), {
      httpMetadata: { contentType: "application/json" },
      ...this.#storage(),
      customMetadata: {
        sessionId: meta.sessionId,
        startedAtMs: String(this.opts.startedAtMs),
        durationMs: String(Math.max(this.#describe(this.#user).durationMs, this.#describe(this.#assistant).durationMs)),
      },
    });
  }

  #storage(): { storageClass?: "Standard" | "InfrequentAccess" } {
    return this.opts.storageClass !== undefined ? { storageClass: this.opts.storageClass } : {};
  }

  #emptyStem(key: string): Stem {
    return {
      key,
      buf: new PartBuffer(),
      head: null,
      multipart: false,
      uploadId: null,
      parts: [],
      partSeq: 2,
      tail: Promise.resolve(),
      cursorBytes: 0,
      dataBytes: 0,
      sampleRateHz: 16000,
      truncated: false,
    };
  }

  #append(stem: Stem, audio: Uint8Array, sampleRateHz: number): void {
    stem.sampleRateHz = sampleRateHz;
    if (this.#maxBytes !== undefined && stem.dataBytes + audio.byteLength > this.#maxBytes) {
      stem.truncated = true;
      return;
    }
    const wallOffset = this.#wallOffsetBytes(sampleRateHz);
    const offsetBytes = Math.max(stem.cursorBytes, wallOffset);
    const rawGap = offsetBytes - stem.cursorBytes;
    const gap = Math.min(rawGap, MAX_GAP_BYTES);
    if (rawGap > MAX_GAP_BYTES) stem.clockSkewed = true;
    if (gap > 0) this.#emitSilence(stem, gap);
    this.#emit(stem, audio.slice());
    stem.cursorBytes = offsetBytes + audio.byteLength;
    stem.dataBytes += audio.byteLength;
  }

  #emitSilence(stem: Stem, bytes: number): void {
    let remaining = bytes;
    while (remaining > 0) {
      const slice = Math.min(remaining, SILENCE_SLICE_BYTES);
      this.#emit(stem, new Uint8Array(slice));
      remaining -= slice;
    }
  }

  #emit(stem: Stem, bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    stem.buf.push(bytes);
    if (!stem.multipart && stem.buf.size >= PART_SIZE_BYTES) {
      stem.head = stem.buf.take(PART_SIZE_BYTES);
      stem.multipart = true;
      this.#enqueueCreate(stem);
    }
    if (stem.multipart) {
      while (stem.buf.size >= PART_SIZE_BYTES) {
        this.#enqueueUpload(stem, stem.partSeq++, stem.buf.take(PART_SIZE_BYTES));
      }
    }
  }

  #enqueueCreate(stem: Stem): void {
    stem.tail = stem.tail.then(async () => {
      const mpu = await this.opts.bucket.createMultipartUpload(stem.key, {
        httpMetadata: { contentType: "audio/wav" },
        ...this.#storage(),
      });
      stem.uploadId = mpu.uploadId;
    });
  }

  #enqueueUpload(stem: Stem, partNumber: number, body: Uint8Array): void {
    stem.tail = stem.tail.then(async () => {
      const mpu = this.opts.bucket.resumeMultipartUpload(stem.key, stem.uploadId!);
      stem.parts.push(await mpu.uploadPart(partNumber, body));
    });
  }

  async #closeStem(stem: Stem): Promise<Uint8Array | null> {
    if (!stem.multipart) {
      const mono = stem.buf.drain();
      await this.opts.bucket.put(stem.key, pcm16ToWav(mono, stem.sampleRateHz, 1), {
        ...this.#storage(),
        httpMetadata: { contentType: "audio/wav" },
      });
      return mono;
    }
    await stem.tail;
    const mpu = this.opts.bucket.resumeMultipartUpload(stem.key, stem.uploadId!);
    const head = stem.head ?? new Uint8Array(0);
    const part1 = concatBytes(wavHeader(stem.cursorBytes, stem.sampleRateHz, 1), head);
    stem.parts.push(await mpu.uploadPart(1, part1));
    const remainder = stem.buf.drain();
    if (remainder.byteLength > 0) stem.parts.push(await mpu.uploadPart(stem.partSeq++, remainder));
    stem.parts.sort((a, b) => a.partNumber - b.partNumber);
    await mpu.complete(stem.parts);
    return null;
  }

  async #writeStereo(userPcm: Uint8Array, assistantMono: Uint8Array, rate: number) {
    const assistantPcm =
      this.#assistant.sampleRateHz === rate
        ? assistantMono
        : pcm16SamplesToBytes(
            resamplePcm16(pcm16BytesToSamples(assistantMono), this.#assistant.sampleRateHz, rate),
          );
    const stereo = interleaveStereoPcm16(userPcm, assistantPcm);
    await this.opts.bucket.put(`${this.#prefix}/conversation.wav`, pcm16ToWav(stereo, rate, 2), {
      ...this.#storage(),
      httpMetadata: { contentType: "audio/wav" },
    });
    return {
      path: `${this.#prefix}/conversation.wav`,
      sampleRateHz: rate,
      channels: 2 as const,
      encoding: "pcm_s16le" as const,
      byteLength: stereo.byteLength,
      durationMs: rate > 0 ? Math.round((stereo.byteLength / 4 / rate) * 1000) : 0,
      omitted: false as const,
    };
  }

  #wallOffsetBytes(sampleRateHz: number): number {
    const elapsedMs = Math.max(0, this.#now() - this.opts.startedAtMs);
    const bytes = Math.floor((elapsedMs * sampleRateHz * 2) / 1000);
    return bytes - (bytes % 2);
  }

  #describe(stem: Stem) {
    return {
      path: stem.key,
      sampleRateHz: stem.sampleRateHz,
      encoding: "pcm_s16le" as const,
      channels: 1 as const,
      byteLength: stem.cursorBytes,
      durationMs: stem.sampleRateHz > 0 ? Math.round((stem.cursorBytes / 2 / stem.sampleRateHz) * 1000) : 0,
      truncated: stem.truncated,
      ...(stem.clockSkewed === true ? { clockSkewed: true } : {}),
    };
  }
}
