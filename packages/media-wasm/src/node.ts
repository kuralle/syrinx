import { createMediaKernel, type MediaKernel } from "./kernel.js";
import { installedMediaKernel, lazyMediaKernel, setMediaKernel } from "./registry.js";

export * from "./index.js";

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

function loadMediaKernel(): MediaKernel {
  const { readFileSync } = process.getBuiltinModule("node:fs");
  const bytes = readFileSync(new URL("../wasm/syrinx_media.wasm", import.meta.url));
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  return createMediaKernel(new runtime.Module(bytes));
}

export function getMediaKernel(): MediaKernel {
  const existing = installedMediaKernel();
  if (existing) return existing;
  const kernel = loadMediaKernel();
  setMediaKernel(kernel);
  return kernel;
}

export const mediaKernel: MediaKernel = lazyMediaKernel(getMediaKernel);
