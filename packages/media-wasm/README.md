# @kuralle-syrinx/media-wasm

The DSP kernel behind Syrinx audio: stateful resampling, ITU-T G.711 μ-law and A-law, and PCM16 RMS, written in `no_std` Rust and compiled to SIMD128 WebAssembly with no host imports.

The package picks its loader from the runtime:

| Condition | Entry | How the module is loaded |
| --- | --- | --- |
| `workerd` | `workers` | static `.wasm` import |
| `node` | `node` | read from `wasm/syrinx_media.wasm` on first use |
| `browser` | `browser` | `await initMediaKernel()` once, then `getMediaKernel()` |

```ts
import { getMediaKernel } from "@kuralle-syrinx/media-wasm";

const downsampler = getMediaKernel().createResampler(24_000, 8_000);
const ulaw = downsampler.pcm16BytesToUlaw(pcm24k);
downsampler.close();
```

Resamplers are causal and keep their history between calls, so splitting a stream into chunks gives the same samples as one call. `flush()` drains the filter delay at the end of an utterance. `align()` removes that delay for one-shot conversion.

## Opus

`@kuralle-syrinx/media-wasm/opus` is one SIMD128 libopus codec for Workers, Node and the browser. The export conditions pick the loader, as above.

```ts
import { createEdgeOpusCodec } from "@kuralle-syrinx/media-wasm/opus";

const codec = createEdgeOpusCodec({ mode: "speech" });
const packets = codec.encodePcm16Frame(pcm48k);
const samples = codec.decodeOpusFrame(packets[0]);
codec.close();
```

| Mode | Application | Bitrate | In-band FEC |
| --- | --- | --- | --- |
| `speech` (default) | VoIP | 32 kbit/s | on |
| `music` | audio | 96 kbit/s | off |

`encodePcm16Frame` keeps a partial 20 ms frame until the next call; pass `true` as the second argument to pad it out. `close()` frees the encoder and decoder. In the browser, `createEdgeOpusCodec` returns a promise.

`pnpm run build:opus` copies `opus_simd.wasm` from `@evan/opus` and regenerates the browser copy.

Rebuild the kernel after changing `rust/src/lib.rs` with `pnpm run build:wasm` (needs `cargo`, the `wasm32-unknown-unknown` target and `wasm-opt`).
