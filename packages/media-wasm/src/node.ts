import { createMediaKernel, type MediaKernel } from "./kernel.js";
import { readWasmModule } from "./node-wasm.js";
import { installedMediaKernel, lazyMediaKernel, setMediaKernel } from "./registry.js";

export * from "./index.js";

export function getMediaKernel(): MediaKernel {
  const existing = installedMediaKernel();
  if (existing) return existing;
  const kernel = createMediaKernel(readWasmModule("syrinx_media.wasm"));
  setMediaKernel(kernel);
  return kernel;
}

export const mediaKernel: MediaKernel = lazyMediaKernel(getMediaKernel);
