import type {} from "./webassembly.js";
import { WINDOW_SAMPLES_16K } from "./vad-state-machine.js";

interface KernelExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  vad_input_f32_ptr(): number;
  vad_input_pcm16_ptr(): number;
  vad_reset(): void;
  vad_process_f32(): number;
  vad_process_pcm16(): number;
}

type WasmRuntime = {
  readonly WebAssembly: {
    readonly Instance: new (module: WebAssembly.Module) => { readonly exports: unknown };
  };
};

export class SileroVadKernel {
  private readonly exports: KernelExports;
  private readonly float32: Float32Array;
  private readonly pcm16: Int16Array;

  constructor(module: WebAssembly.Module) {
    const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
    this.exports = new runtime.Instance(module).exports as KernelExports;
    const { buffer } = this.exports.memory;
    this.float32 = new Float32Array(buffer, this.exports.vad_input_f32_ptr(), WINDOW_SAMPLES_16K);
    this.pcm16 = new Int16Array(buffer, this.exports.vad_input_pcm16_ptr(), WINDOW_SAMPLES_16K);
  }

  processFloat32(window: Float32Array): number {
    assertWindow(window.length);
    this.float32.set(window);
    return this.exports.vad_process_f32();
  }

  processPcm16(window: Int16Array): number {
    assertWindow(window.length);
    this.pcm16.set(window);
    return this.exports.vad_process_pcm16();
  }

  reset(): void {
    this.exports.vad_reset();
  }
}

function assertWindow(samples: number): void {
  if (samples !== WINDOW_SAMPLES_16K) {
    throw new RangeError(`Silero VAD needs ${String(WINDOW_SAMPLES_16K)} samples per window, got ${String(samples)}`);
  }
}
