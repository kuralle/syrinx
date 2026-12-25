import type {} from "./webassembly.js";
declare const process: {
  getBuiltinModule(id: "node:fs"): { readFileSync(path: URL): Uint8Array };
};

declare global {
  interface ImportMeta {
    url: string;
  }
}

type WasmRuntime = {
  readonly WebAssembly: { readonly Module: new (bytes: Uint8Array) => WebAssembly.Module };
};

export function readWasmModule(fileName: string): WebAssembly.Module {
  const { readFileSync } = process.getBuiltinModule("node:fs");
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  return new runtime.Module(readFileSync(new URL(`../wasm/${fileName}`, import.meta.url)));
}
