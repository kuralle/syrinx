import opusWasm from "../wasm/opus_simd.wasm";
import { createOpusCodecFromModule, type BrowserOpusCodec, type OpusCodecOptions } from "./opus.js";

export * from "./opus.js";

export function createBrowserOpusCodec(opts?: OpusCodecOptions): BrowserOpusCodec {
  return createOpusCodecFromModule(opusWasm, opts);
}

export { createBrowserOpusCodec as createEdgeOpusCodec };
