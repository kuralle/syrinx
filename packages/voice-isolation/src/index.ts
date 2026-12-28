import type {} from "./webassembly.js";
import { readFileSync } from "node:fs";
import { VoiceIsolationProcessor, sharedIsolationModel } from "./voice-isolation.js";

type WasmRuntime = {
  readonly WebAssembly: { readonly Module: new (bytes: Uint8Array) => WebAssembly.Module };
};

const openModel = sharedIsolationModel(() => {
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  return new runtime.Module(readFileSync(new URL("../wasm/voice_isolation.wasm", import.meta.url)));
});

export class VoiceIsolation extends VoiceIsolationProcessor {
  constructor() {
    super(openModel());
  }
}
