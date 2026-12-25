import type {} from "./webassembly.js";
export const BROWSER_OPUS_SAMPLE_RATE_HZ = 48_000;
export const BROWSER_OPUS_FRAME_DURATION_MS = 20;

export type OpusMode = "speech" | "music";
export type OpusSampleRateHz = 48_000 | 24_000 | 16_000 | 8_000;

export interface OpusCodecOptions {
  readonly sampleRateHz?: OpusSampleRateHz;
  readonly mode?: OpusMode;
  readonly bitrate?: number;
  readonly fec?: boolean;
  readonly frameDurationMs?: number;
}

export interface BrowserOpusCodec {
  readonly sampleRateHz: number;
  readonly frameSamples: number;
  readonly mode: OpusMode;
  encodePcm16Frame(samples: Int16Array, flush?: boolean): Uint8Array[];
  decodeOpusFrame(wire: Uint8Array): Int16Array;
  reset(): void;
  drop(): void;
  close(): void;
}

interface OpusExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  malloc(bytes: number): number;
  free(ptr: number): void;
  opus_strerror(code: number): number;
  opus_encoder_get_size(channels: number): number;
  opus_encoder_init(ptr: number, sampleRateHz: number, channels: number, application: number): number;
  opus_encoder_ctl_set(ptr: number, request: number, value: number): number;
  opus_encode(ptr: number, pcm: number, samples: number, out: number, capacity: number): number;
  opus_decoder_get_size(channels: number): number;
  opus_decoder_init(ptr: number, sampleRateHz: number, channels: number): number;
  opus_decode(ptr: number, wire: number, bytes: number, pcm: number, capacity: number, fec: number): number;
}

interface OpusRuntime {
  readonly wasm: OpusExports;
  readonly packetPtr: number;
  readonly pcmPtr: number;
}

type WasmRuntime = {
  readonly WebAssembly: {
    readonly Instance: new (mod: WebAssembly.Module, imports: object) => { readonly exports: unknown };
  };
};

const CHANNELS = 1;
const SET_BITRATE = 4002;
const SET_INBAND_FEC = 4012;
const SET_SIGNAL = 4024;
const PACKET_BYTES = 8_192;
const MAX_FRAME_SAMPLES = 5_760;
const PROFILES = {
  speech: { application: 2048, signal: 3001, bitrate: 32_000, fec: true },
  music: { application: 2049, signal: 3002, bitrate: 96_000, fec: false },
} as const;

const runtimes = new WeakMap<WebAssembly.Module, OpusRuntime>();

function allocate(wasm: OpusExports, bytes: number): number {
  const ptr = wasm.malloc(bytes);
  if (ptr === 0) throw new Error(`opus could not allocate ${String(bytes)} bytes`);
  return ptr;
}

function runtimeFor(mod: WebAssembly.Module): OpusRuntime {
  const existing = runtimes.get(mod);
  if (existing) return existing;
  const { WebAssembly: host } = globalThis as unknown as WasmRuntime;
  const noop = (): void => undefined;
  const wasm = new host.Instance(mod, {
    wasi_snapshot_preview1: { fd_seek: noop, fd_write: noop, fd_close: noop, proc_exit: noop },
    env: { emscripten_notify_memory_growth: noop },
  }).exports as OpusExports;
  const runtime = {
    wasm,
    packetPtr: allocate(wasm, PACKET_BYTES),
    pcmPtr: allocate(wasm, MAX_FRAME_SAMPLES * 2),
  };
  runtimes.set(mod, runtime);
  return runtime;
}

function check(wasm: OpusExports, code: number): number {
  if (code >= 0) return code;
  const heap = new Uint8Array(wasm.memory.buffer);
  const start = wasm.opus_strerror(code);
  throw new Error(`opus: ${String.fromCharCode(...heap.subarray(start, heap.indexOf(0, start)))}`);
}

export function opusMemoryByteLength(mod: WebAssembly.Module): number {
  return runtimeFor(mod).wasm.memory.buffer.byteLength;
}

export function createOpusCodecFromModule(mod: WebAssembly.Module, opts: OpusCodecOptions = {}): BrowserOpusCodec {
  const { wasm, packetPtr, pcmPtr } = runtimeFor(mod);
  const mode = opts.mode ?? "speech";
  const profile = PROFILES[mode];
  const sampleRateHz = opts.sampleRateHz ?? BROWSER_OPUS_SAMPLE_RATE_HZ;
  const frameSamples = Math.round((sampleRateHz * (opts.frameDurationMs ?? BROWSER_OPUS_FRAME_DURATION_MS)) / 1000);
  const remainder = new Int16Array(frameSamples);
  let held = 0;
  let encoder = 0;
  let decoder = 0;

  const close = (): void => {
    if (encoder !== 0) wasm.free(encoder);
    if (decoder !== 0) wasm.free(decoder);
    encoder = 0;
    decoder = 0;
    held = 0;
  };

  try {
    encoder = allocate(wasm, wasm.opus_encoder_get_size(CHANNELS));
    check(wasm, wasm.opus_encoder_init(encoder, sampleRateHz, CHANNELS, profile.application));
    check(wasm, wasm.opus_encoder_ctl_set(encoder, SET_SIGNAL, profile.signal));
    check(wasm, wasm.opus_encoder_ctl_set(encoder, SET_BITRATE, opts.bitrate ?? profile.bitrate));
    check(wasm, wasm.opus_encoder_ctl_set(encoder, SET_INBAND_FEC, (opts.fec ?? profile.fec) ? 1 : 0));
    decoder = allocate(wasm, wasm.opus_decoder_get_size(CHANNELS));
    check(wasm, wasm.opus_decoder_init(decoder, sampleRateHz, CHANNELS));
  } catch (error) {
    close();
    throw error;
  }

  const requireOpen = (): void => {
    if (encoder === 0) throw new Error("opus codec is closed");
  };
  const encodeFrame = (frame: Int16Array): Uint8Array => {
    new Int16Array(wasm.memory.buffer, pcmPtr, frameSamples).set(frame);
    const bytes = check(wasm, wasm.opus_encode(encoder, pcmPtr, frameSamples, packetPtr, PACKET_BYTES));
    return new Uint8Array(wasm.memory.buffer, packetPtr, bytes).slice();
  };

  return {
    sampleRateHz,
    frameSamples,
    mode,
    encodePcm16Frame(samples, flush = false) {
      requireOpen();
      const frames: Uint8Array[] = [];
      let offset = 0;
      while (offset < samples.length) {
        const take = Math.min(samples.length - offset, frameSamples - held);
        const piece = samples.subarray(offset, offset + take);
        offset += take;
        if (take === frameSamples) {
          frames.push(encodeFrame(piece));
          continue;
        }
        remainder.set(piece, held);
        held += take;
        if (held === frameSamples) {
          frames.push(encodeFrame(remainder));
          held = 0;
        }
      }
      if (flush && held > 0) {
        frames.push(encodeFrame(remainder.fill(0, held)));
        held = 0;
      }
      return frames;
    },
    decodeOpusFrame(wire) {
      requireOpen();
      if (wire.byteLength === 0 || wire.byteLength > PACKET_BYTES) {
        throw new RangeError(`opus packet must hold 1 to ${String(PACKET_BYTES)} bytes, got ${String(wire.byteLength)}`);
      }
      new Uint8Array(wasm.memory.buffer, packetPtr, wire.byteLength).set(wire);
      const samples = check(
        wasm,
        wasm.opus_decode(decoder, packetPtr, wire.byteLength, pcmPtr, MAX_FRAME_SAMPLES, 0),
      );
      return new Int16Array(wasm.memory.buffer, pcmPtr, samples).slice();
    },
    reset() {
      held = 0;
    },
    drop: close,
    close,
  };
}
