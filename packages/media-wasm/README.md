# @kuralle-syrinx/media-wasm

Audio processing for [Syrinx](https://github.com/kuralle/syrinx) in WebAssembly: resampling, G.711, G.722, mixing and Opus. The same binaries run on Node.js 22, Cloudflare Workers and browsers.

Syrinx uses this package for you. Install it directly only if you process audio yourself.

## Install

```bash
npm install @kuralle-syrinx/media-wasm
```

Your runtime picks the right loader through package export conditions.

## Convert audio

This turns 24 kHz PCM16 into 8 kHz μ-law on Node.js or Workers:

```ts
import { getMediaKernel } from '@kuralle-syrinx/media-wasm';

export function toPhoneAudio(pcm24k: Uint8Array): Uint8Array {
  const resampler = getMediaKernel().createResampler(24000, 8000);
  try {
    return resampler.pcm16BytesToUlaw(pcm24k);
  } finally {
    resampler.close();
  }
}
```

For a stream, keep one resampler and call it for each chunk. It remembers earlier samples, so chunks join without clicks. Always call `close()`.

In a browser, `await initMediaKernel()` once before you call `getMediaKernel()`.

## Encode and decode Opus

```ts
import { createEdgeOpusCodec } from '@kuralle-syrinx/media-wasm/opus';

export async function encode(pcm48k: Int16Array): Promise<Uint8Array[]> {
  const codec = await createEdgeOpusCodec({ mode: 'speech' });
  try {
    return [...codec.encodePcm16Frame(pcm48k, true)];
  } finally {
    codec.close();
  }
}
```

| Mode | Bitrate | Loss protection |
|---|---|---|
| `speech` (default) | 32 kbit/s | On |
| `music` | 96 kbit/s | Off |

Opus input is 48 kHz mono PCM16. In a browser, `createEdgeOpusCodec` returns a promise. Elsewhere it returns the codec at once, and `await` works for both.

## Subpaths

| Path | Contents |
|---|---|
| `.` | Audio kernel for the current runtime |
| `./node`, `./workers`, `./browser` | Audio kernel for one runtime |
| `./kernel` | `createMediaKernel(module)`, for your own `WebAssembly.Module` |
| `./opus` | Opus codec for the current runtime |
| `./opus/node`, `./opus/workers`, `./opus/browser` | Opus codec for one runtime |

## Rebuild the binaries

Contributors need Rust with the `wasm32-unknown-unknown` target, and `wasm-opt`. From the repository root:

```bash
pnpm --filter @kuralle-syrinx/media-wasm build:wasm
pnpm --filter @kuralle-syrinx/media-wasm build:opus
```

## Documentation

- [Architecture](https://syrinx.asyncdot.com/reference/architecture/)
- [Codecs, DTMF and transfer](https://syrinx.asyncdot.com/telephony/codecs-dtmf-transfer/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/media-wasm)

## License

MIT
