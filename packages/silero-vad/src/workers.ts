/// <reference path="../wasm.d.ts" />
import type {} from "./webassembly.js";
import sileroVadWasm from "../wasm/silero_vad.wasm";
import { SileroVadKernel } from "./kernel.js";
import { SileroVADPlugin as WasmSileroVADPlugin } from "./plugin.js";

export { SileroVadKernel } from "./kernel.js";

export class SileroVADPlugin extends WasmSileroVADPlugin {
  constructor(load: () => WebAssembly.Module = () => sileroVadWasm) {
    super(load);
  }
}

export function createSileroVadKernel(): SileroVadKernel {
  return new SileroVadKernel(sileroVadWasm);
}
