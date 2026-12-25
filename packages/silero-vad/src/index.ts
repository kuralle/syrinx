import type {} from "./webassembly.js";
import { readFileSync } from "node:fs";
import { SileroVadKernel } from "./kernel.js";
import { SileroVADPlugin as WasmSileroVADPlugin } from "./plugin.js";

export { SileroVadKernel } from "./kernel.js";

type WasmRuntime = {
  readonly WebAssembly: { readonly Module: new (bytes: Uint8Array) => WebAssembly.Module };
};

let cached: WebAssembly.Module | null = null;

function loadModule(): WebAssembly.Module {
  if (cached) return cached;
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  cached = new runtime.Module(readFileSync(new URL("../wasm/silero_vad.wasm", import.meta.url)));
  return cached;
}

export class SileroVADPlugin extends WasmSileroVADPlugin {
  constructor(load: () => WebAssembly.Module = loadModule) {
    super(load);
  }
}

export function createSileroVadKernel(): SileroVadKernel {
  return new SileroVadKernel(loadModule());
}
