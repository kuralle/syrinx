import wasmModule from "../wasm/syrinx_media.wasm";
import { createMediaKernel, type MediaKernel } from "./kernel.js";
import { installedMediaKernel, lazyMediaKernel, setMediaKernel } from "./registry.js";

export * from "./index.js";

export function getMediaKernel(): MediaKernel {
  const existing = installedMediaKernel();
  if (existing) return existing;
  const kernel = createMediaKernel(wasmModule);
  setMediaKernel(kernel);
  return kernel;
}

export const mediaKernel: MediaKernel = lazyMediaKernel(getMediaKernel);
