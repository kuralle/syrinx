import type {} from "./webassembly.js";
import type { AudioFormat, AudioFrameView, AudioProcessor } from "@kuralle-syrinx/core";
import { pcm16BytesToSamples, pcm16SamplesToBytes } from "@kuralle-syrinx/core/audio";

const HOP_SAMPLES = 128;

interface IsolationExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  model_load(): number;
  stream_open(): number;
  stream_close(stream: number): void;
  stream_audio(stream: number): number;
  stream_hear(model: number, stream: number): void;
}

export interface IsolationModel {
  readonly wasm: IsolationExports;
  readonly model: number;
}

type WasmRuntime = {
  readonly WebAssembly: {
    readonly Instance: new (module: WebAssembly.Module) => { readonly exports: unknown };
  };
};

export function sharedIsolationModel(loadModule: () => WebAssembly.Module): () => IsolationModel {
  let loaded: IsolationModel | null = null;
  return () => {
    if (!loaded) {
      const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
      const wasm = new runtime.Instance(loadModule()).exports as IsolationExports;
      loaded = { wasm, model: wasm.model_load() };
    }
    return loaded;
  };
}

export class VoiceIsolationProcessor implements AudioProcessor {
  readonly name = "voice-isolation";
  readonly requiredFormat: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 16000, channels: 1 };
  private readonly stream: number;
  private samplesInHop = 0;
  private cleaned = new Int16Array(0);

  constructor(private readonly shared: IsolationModel) {
    this.stream = shared.wasm.stream_open();
  }

  process(frame: AudioFrameView): AudioFrameView {
    frame.bytes = pcm16SamplesToBytes(this.isolate(pcm16BytesToSamples(frame.bytes)));
    return frame;
  }

  close(): void {
    this.shared.wasm.stream_close(this.stream);
  }

  private isolate(heard: Int16Array): Int16Array {
    const { wasm, model } = this.shared;
    const hop = new Float32Array(wasm.memory.buffer, wasm.stream_audio(this.stream), HOP_SAMPLES);
    const newlyCleaned = Math.floor((this.samplesInHop + heard.length) / HOP_SAMPLES) * HOP_SAMPLES;
    const ready = new Int16Array(Math.max(heard.length, this.cleaned.length + newlyCleaned));
    let end = ready.length - newlyCleaned;
    ready.set(this.cleaned, end - this.cleaned.length);
    for (const sample of heard) {
      hop[this.samplesInHop++] = sample / 32768;
      if (this.samplesInHop < HOP_SAMPLES) continue;
      wasm.stream_hear(model, this.stream);
      for (const value of hop) ready[end++] = Math.round(value * 32767);
      this.samplesInHop = 0;
    }
    this.cleaned = ready.slice(heard.length);
    return ready.subarray(0, heard.length);
  }
}
