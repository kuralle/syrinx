import { createMediaKernel, type MediaKernel } from "./kernel.js";
import { installedMediaKernel, lazyMediaKernel, setMediaKernel } from "./registry.js";
import { WASM_BASE64 } from "./wasm-bytes.js";

export * from "./index.js";

type WasmRuntime = {
  readonly WebAssembly: { compile(bytes: Uint8Array): Promise<WebAssembly.Module> };
};

let pending: Promise<MediaKernel> | null = null;

export function getWasmBytes(): Uint8Array {
  const binary = atob(WASM_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function initMediaKernel(): Promise<MediaKernel> {
  const existing = installedMediaKernel();
  if (existing) return Promise.resolve(existing);
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  pending ??= runtime
    .compile(getWasmBytes())
    .then((mod) => {
      const kernel = createMediaKernel(mod);
      setMediaKernel(kernel);
      return kernel;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function peekMediaKernel(): MediaKernel | null {
  return installedMediaKernel();
}

export function getMediaKernel(): MediaKernel {
  const existing = installedMediaKernel();
  if (existing) return existing;
  throw new Error("media kernel is not initialized; await initMediaKernel() before using audio conversion");
}

export const mediaKernel: MediaKernel = lazyMediaKernel(getMediaKernel);
