import type {} from "./webassembly.js";
export interface KernelResampler {
  readonly sourceSampleRateHz: number;
  readonly targetSampleRateHz: number;
  processPcm16(input: Int16Array): Int16Array;
  processFloat32(input: Float32Array): Int16Array;
  ulawToPcm16Bytes(ulaw: Uint8Array): Uint8Array;
  alawToPcm16Bytes(alaw: Uint8Array): Uint8Array;
  pcm16BytesToUlaw(pcm: Uint8Array): Uint8Array;
  pcm16BytesToAlaw(pcm: Uint8Array): Uint8Array;
  align(): void;
  flush(): Int16Array;
  reset(): void;
  close(): void;
}

export interface MediaKernel {
  memoryByteLength(): number;
  createResampler(sourceSampleRateHz: number, targetSampleRateHz: number): KernelResampler;
  decodeMuLaw(input: Uint8Array): Int16Array;
  encodeMuLaw(input: Int16Array): Uint8Array;
  decodeALaw(input: Uint8Array): Int16Array;
  encodeALaw(input: Int16Array): Uint8Array;
  pcm16Rms(input: Int16Array): number;
}

interface KernelExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  init_tables(): void;
  in_buf_ptr(): number;
  in_buf_len(): number;
  out_buf_ptr(): number;
  out_buf_len(): number;
  resampler_create(inRate: number, outRate: number): number;
  resampler_reset(handle: number): number;
  resampler_align(handle: number): number;
  resampler_flush(handle: number): number;
  resampler_destroy(handle: number): number;
  resample_pcm16(handle: number, bytes: number): number;
  resample_f32_to_pcm16(handle: number, bytes: number): number;
  mulaw_decode_pcm16(length: number): number;
  mulaw_encode_pcm16(bytes: number): number;
  alaw_decode_pcm16(length: number): number;
  alaw_encode_pcm16(bytes: number): number;
  twilio_inbound_ulaw_to_pcm16(handle: number, length: number): number;
  twilio_outbound_pcm16_to_ulaw(handle: number, bytes: number): number;
  telnyx_inbound_alaw_to_pcm16(handle: number, length: number): number;
  telnyx_outbound_pcm16_to_alaw(handle: number, bytes: number): number;
  pcm16_rms(bytes: number): number;
}

interface Instance {
  readonly exports: KernelExports;
  readonly inBytes: Uint8Array;
  readonly inPcm16: Int16Array;
  readonly inFloat32: Float32Array;
  readonly outBytes: Uint8Array;
  readonly outPcm16: Int16Array;
}

type WasmRuntime = {
  readonly WebAssembly: {
    readonly Instance: new (module: WebAssembly.Module, imports: object) => { readonly exports: unknown };
  };
};

const ERR_FULL = -1;
const ERR_RATE = -2;
const ERR_ARENA = -3;
const MAX_IN_SAMPLES = 8_192;
const MAX_OUT_SAMPLES = 8_192;
const MAX_G711_SAMPLES = 16_384;
const OUTPUT_SLACK = 4;

function instantiate(mod: WebAssembly.Module): Instance {
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  const exports = new runtime.Instance(mod, {}).exports as KernelExports;
  exports.init_tables();
  const { buffer } = exports.memory;
  const inPtr = exports.in_buf_ptr();
  const inLength = exports.in_buf_len();
  const outPtr = exports.out_buf_ptr();
  const outLength = exports.out_buf_len();
  return {
    exports,
    inBytes: new Uint8Array(buffer, inPtr, inLength),
    inPcm16: new Int16Array(buffer, inPtr, inLength >> 1),
    inFloat32: new Float32Array(buffer, inPtr, inLength >> 2),
    outBytes: new Uint8Array(buffer, outPtr, outLength),
    outPcm16: new Int16Array(buffer, outPtr, outLength >> 1),
  };
}

function gcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    [x, y] = [y, x % y];
  }
  return x;
}

function accepted(result: number): number {
  if (result < 0) throw new Error("media kernel rejected the input");
  return result;
}

function concatPcm16(chunks: readonly Int16Array[]): Int16Array {
  const output = new Int16Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function inChunks<T>(
  length: number,
  maxLength: number,
  run: (start: number, end: number) => T,
  concat: (chunks: readonly T[]) => T,
): T {
  if (length <= maxLength) return run(0, length);
  const chunks: T[] = [];
  for (let start = 0; start < length; start += maxLength) {
    chunks.push(run(start, Math.min(length, start + maxLength)));
  }
  return concat(chunks);
}

const registry =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<{ readonly instance: Instance; readonly handle: number }>(
        ({ instance, handle }) => {
          instance.exports.resampler_destroy(handle);
        },
      )
    : null;

class WasmResampler implements KernelResampler {
  private open = true;

  constructor(
    private readonly instance: Instance,
    private readonly handle: number,
    readonly sourceSampleRateHz: number,
    readonly targetSampleRateHz: number,
    private readonly maxInput: number,
  ) {
    registry?.register(this, { instance, handle }, this);
  }

  processPcm16(input: Int16Array): Int16Array {
    this.assertOpen();
    return inChunks(
      input.length,
      this.maxInput,
      (start, end) => {
        this.instance.inPcm16.set(input.subarray(start, end));
        const bytes = accepted(this.instance.exports.resample_pcm16(this.handle, (end - start) * 2));
        return this.instance.outPcm16.slice(0, bytes >> 1);
      },
      concatPcm16,
    );
  }

  processFloat32(input: Float32Array): Int16Array {
    this.assertOpen();
    return inChunks(
      input.length,
      this.maxInput,
      (start, end) => {
        this.instance.inFloat32.set(input.subarray(start, end));
        const bytes = accepted(this.instance.exports.resample_f32_to_pcm16(this.handle, (end - start) * 4));
        return this.instance.outPcm16.slice(0, bytes >> 1);
      },
      concatPcm16,
    );
  }

  ulawToPcm16Bytes(ulaw: Uint8Array): Uint8Array {
    return this.inbound(ulaw, (length) => this.instance.exports.twilio_inbound_ulaw_to_pcm16(this.handle, length));
  }

  alawToPcm16Bytes(alaw: Uint8Array): Uint8Array {
    return this.inbound(alaw, (length) => this.instance.exports.telnyx_inbound_alaw_to_pcm16(this.handle, length));
  }

  pcm16BytesToUlaw(pcm: Uint8Array): Uint8Array {
    return this.outbound(pcm, (bytes) => this.instance.exports.twilio_outbound_pcm16_to_ulaw(this.handle, bytes));
  }

  pcm16BytesToAlaw(pcm: Uint8Array): Uint8Array {
    return this.outbound(pcm, (bytes) => this.instance.exports.telnyx_outbound_pcm16_to_alaw(this.handle, bytes));
  }

  align(): void {
    this.assertOpen();
    accepted(this.instance.exports.resampler_align(this.handle));
  }

  flush(): Int16Array {
    this.assertOpen();
    const bytes = accepted(this.instance.exports.resampler_flush(this.handle));
    return this.instance.outPcm16.slice(0, bytes >> 1);
  }

  reset(): void {
    this.assertOpen();
    accepted(this.instance.exports.resampler_reset(this.handle));
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    registry?.unregister(this);
    this.instance.exports.resampler_destroy(this.handle);
  }

  private inbound(input: Uint8Array, call: (length: number) => number): Uint8Array {
    this.assertOpen();
    return inChunks(
      input.length,
      this.maxInput,
      (start, end) => {
        this.instance.inBytes.set(input.subarray(start, end));
        const bytes = accepted(call(end - start));
        return this.instance.outBytes.slice(0, bytes);
      },
      concatBytes,
    );
  }

  private outbound(pcm: Uint8Array, call: (bytes: number) => number): Uint8Array {
    this.assertOpen();
    if (pcm.length % 2 !== 0) throw new RangeError("PCM16 byte length must be even");
    return inChunks(
      pcm.length >> 1,
      this.maxInput,
      (start, end) => {
        this.instance.inBytes.set(pcm.subarray(start * 2, end * 2));
        const length = accepted(call((end - start) * 2));
        return this.instance.outBytes.slice(0, length);
      },
      concatBytes,
    );
  }

  private assertOpen(): void {
    if (!this.open) throw new Error("media kernel resampler is closed");
  }
}

export function createMediaKernel(mod: WebAssembly.Module): MediaKernel {
  const first = instantiate(mod);
  const instances: Instance[] = [first];

  const allocate = (inRate: number, outRate: number): { instance: Instance; handle: number } => {
    for (const instance of instances) {
      const handle = instance.exports.resampler_create(inRate, outRate);
      if (handle >= 0) return { instance, handle };
      if (handle === ERR_RATE) throw new RangeError(`unsupported resample rates ${inRate} -> ${outRate}`);
      if (handle !== ERR_FULL && handle !== ERR_ARENA) throw new Error("media kernel failed to create a resampler");
    }
    const instance = instantiate(mod);
    instances.push(instance);
    const handle = instance.exports.resampler_create(inRate, outRate);
    if (handle < 0) throw new Error("media kernel failed to create a resampler");
    return { instance, handle };
  };

  const decode = (input: Uint8Array, call: (length: number) => number): Int16Array =>
    inChunks(
      input.length,
      MAX_G711_SAMPLES,
      (start, end) => {
        first.inBytes.set(input.subarray(start, end));
        const bytes = accepted(call(end - start));
        return first.outPcm16.slice(0, bytes >> 1);
      },
      concatPcm16,
    );

  const encode = (input: Int16Array, call: (bytes: number) => number): Uint8Array =>
    inChunks(
      input.length,
      MAX_G711_SAMPLES,
      (start, end) => {
        first.inPcm16.set(input.subarray(start, end));
        const length = accepted(call((end - start) * 2));
        return first.outBytes.slice(0, length);
      },
      concatBytes,
    );

  return {
    memoryByteLength: () => instances.reduce((total, instance) => total + instance.exports.memory.buffer.byteLength, 0),
    createResampler(sourceSampleRateHz, targetSampleRateHz) {
      if (
        !Number.isInteger(sourceSampleRateHz) ||
        !Number.isInteger(targetSampleRateHz) ||
        sourceSampleRateHz <= 0 ||
        targetSampleRateHz <= 0
      ) {
        throw new RangeError(`unsupported resample rates ${sourceSampleRateHz} -> ${targetSampleRateHz}`);
      }
      const { instance, handle } = allocate(sourceSampleRateHz, targetSampleRateHz);
      const divisor = gcd(sourceSampleRateHz, targetSampleRateHz);
      const up = targetSampleRateHz / divisor;
      const down = sourceSampleRateHz / divisor;
      const maxInput = Math.max(1, Math.min(MAX_IN_SAMPLES, Math.floor(((MAX_OUT_SAMPLES - OUTPUT_SLACK) * down) / up)));
      return new WasmResampler(instance, handle, sourceSampleRateHz, targetSampleRateHz, maxInput);
    },
    decodeMuLaw: (input) => decode(input, (length) => first.exports.mulaw_decode_pcm16(length)),
    encodeMuLaw: (input) => encode(input, (bytes) => first.exports.mulaw_encode_pcm16(bytes)),
    decodeALaw: (input) => decode(input, (length) => first.exports.alaw_decode_pcm16(length)),
    encodeALaw: (input) => encode(input, (bytes) => first.exports.alaw_encode_pcm16(bytes)),
    pcm16Rms(input) {
      if (input.length === 0) return 0;
      let energy = 0;
      for (let start = 0; start < input.length; start += MAX_G711_SAMPLES) {
        const chunk = input.subarray(start, Math.min(input.length, start + MAX_G711_SAMPLES));
        first.inPcm16.set(chunk);
        const rms = first.exports.pcm16_rms(chunk.length * 2);
        energy += rms * rms * chunk.length;
      }
      return Math.sqrt(energy / input.length);
    },
  };
}
