import type {} from "./webassembly.js";
import type { OpenTurnModel, TurnModel } from "./turn-model.js";

const STEP_SAMPLES = 2560;
const FRAME_SAMPLES = 320;
const FRAMES_PER_STEP = STEP_SAMPLES / FRAME_SAMPLES;

interface TurnExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  model_load(): number;
  stream_open(): number;
  stream_close(stream: number): void;
  stream_audio(stream: number): number;
  stream_probs(stream: number): number;
  stream_step(model: number, stream: number, commit: boolean): void;
}

type WasmRuntime = {
  readonly WebAssembly: {
    readonly Instance: new (module: WebAssembly.Module) => { readonly exports: unknown };
  };
};

export function sharedTurnModel(loadModule: () => WebAssembly.Module): OpenTurnModel {
  let loaded: { readonly wasm: TurnExports; readonly model: number } | null = null;
  return () => {
    if (!loaded) {
      const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
      const wasm = new runtime.Instance(loadModule()).exports as TurnExports;
      loaded = { wasm, model: wasm.model_load() };
    }
    return new WasmTurnModel(loaded.wasm, loaded.model);
  };
}

class WasmTurnModel implements TurnModel {
  private readonly stream: number;
  private readonly pending = new Float32Array(STEP_SAMPLES);
  private pendingSamples = 0;
  private latest = 0;

  constructor(
    private readonly wasm: TurnExports,
    private readonly model: number,
  ) {
    this.stream = wasm.stream_open();
  }

  hear(samples: Int16Array): number | null {
    let heard: number | null = null;
    for (const sample of samples) {
      this.pending[this.pendingSamples++] = sample / 32768;
      if (this.pendingSamples < STEP_SAMPLES) continue;
      heard = this.latest = this.run(FRAMES_PER_STEP, true);
      this.pending.fill(0);
      this.pendingSamples = 0;
    }
    return heard;
  }

  score(): number {
    const frames = Math.floor(this.pendingSamples / FRAME_SAMPLES);
    return frames === 0 ? this.latest : this.run(frames, false);
  }

  close(): void {
    this.wasm.stream_close(this.stream);
  }

  private run(frames: number, commit: boolean): number {
    const { memory, stream_audio, stream_probs, stream_step } = this.wasm;
    new Float32Array(memory.buffer, stream_audio(this.stream), STEP_SAMPLES).set(this.pending);
    stream_step(this.model, this.stream, commit);
    return new Float32Array(memory.buffer, stream_probs(this.stream), FRAMES_PER_STEP)[frames - 1]!;
  }
}
