import type {} from "./webassembly.js";
import { createOpusCodecFromModule, type BrowserOpusCodec, type OpusCodecOptions } from "./opus.js";
import { readWasmModule } from "./node-wasm.js";

export * from "./opus.js";

let opusWasm: WebAssembly.Module | null = null;

export function createBrowserOpusCodec(opts?: OpusCodecOptions): BrowserOpusCodec {
  opusWasm ??= readWasmModule("opus_simd.wasm");
  return createOpusCodecFromModule(opusWasm, opts);
}

export { createBrowserOpusCodec as createEdgeOpusCodec };
