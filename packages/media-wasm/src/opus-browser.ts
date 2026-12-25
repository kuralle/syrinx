import type {} from "./webassembly.js";
import { decodeBase64 } from "./base64.js";
import { createOpusCodecFromModule, type BrowserOpusCodec, type OpusCodecOptions } from "./opus.js";

export * from "./opus.js";

type WasmRuntime = {
  readonly WebAssembly: { compile(bytes: Uint8Array): Promise<WebAssembly.Module> };
};

let loading: Promise<WebAssembly.Module> | null = null;

export function loadBrowserOpusModule(): Promise<WebAssembly.Module> {
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  loading ??= import("./opus-bytes.js")
    .then(({ OPUS_WASM_BASE64 }) => runtime.compile(decodeBase64(OPUS_WASM_BASE64)))
    .catch((error: unknown) => {
      loading = null;
      throw error;
    });
  return loading;
}

export async function createBrowserOpusCodec(opts?: OpusCodecOptions): Promise<BrowserOpusCodec> {
  return createOpusCodecFromModule(await loadBrowserOpusModule(), opts);
}

export { createBrowserOpusCodec as createEdgeOpusCodec };
