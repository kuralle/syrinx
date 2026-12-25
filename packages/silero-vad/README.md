# @kuralle-syrinx/silero-vad

Silero voice activity detection for [Syrinx](https://github.com/kuralle/syrinx).

> Silero VAD plugin for Syrinx — WebAssembly voice activity detection for Node and Workers

```bash
npm install @kuralle-syrinx/silero-vad
```

`SileroVADPlugin` runs Silero VAD v5 over the inbound 16 kHz audio with a Rust
WebAssembly (SIMD) kernel. The weights are inside the `.wasm` file, so there is no ONNX
runtime to install and no model to download. The plugin emits speech-start and speech-end
packets so the engine knows when the caller is talking.

```ts
import { SileroVADPlugin } from '@kuralle-syrinx/silero-vad';
session.registerPlugin('vad', new SileroVADPlugin());
```

Inference is **stateful** and synchronous: each 32 ms window is scored inside the
`vad.audio` handler, in order, with no queue behind it.

On Cloudflare Workers, import from `@kuralle-syrinx/silero-vad/workers`. It loads the same
kernel through a static `.wasm` import. Elsewhere, pass a compiled `WebAssembly.Module` as
the `wasm_module` config to supply the kernel yourself.

`pnpm build:wasm` rebuilds the kernel from `rust/` and the ONNX weights in `models/`.

## License

MIT
