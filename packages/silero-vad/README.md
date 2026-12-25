# @kuralle-syrinx/silero-vad

Voice activity detection for [Syrinx](https://github.com/kuralle/syrinx) voice agents. It tells the agent when the caller starts and stops speaking.

It runs the Silero v5 model as pure WebAssembly with SIMD, on Node.js 22 and Cloudflare Workers. The model is inside the package. There is nothing to download and no native module.

## Install

```bash
npm install @kuralle-syrinx/silero-vad @kuralle-syrinx/core
```

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { SileroVADPlugin } from '@kuralle-syrinx/silero-vad';

const session = new VoiceAgentSession({
  plugins: { vad: { threshold: 0.5, min_silence_duration_ms: 200 } },
});
session.registerPlugin('vad', new SileroVADPlugin());
```

Add `stt`, `bridge` and `tts` plugins to complete the agent. The same import works on Workers.

## Options

| Key | Default | Meaning |
|---|---|---|
| `threshold` | `0.5` | Speech probability needed to count as speech |
| `min_silence_duration_ms` | `200` | Silence that ends speech |
| `speech_start_duration_ms` | `32` | Speech needed before it counts as started |
| `speech_pad_ms` | `80` | Padding around speech |
| `min_volume` | `0` | Ignore audio quieter than this |
| `volume_smoothing_alpha` | `0.3` | How fast the volume estimate changes |
| `speaking_state_reset_interval_ms` | `12000` | How often to reset the model during long speech |
| `sample_rate` | `16000` | Must be `16000` |
| `wasm_module` | Built in | Your own compiled `WebAssembly.Module` |

If noise triggers the agent, raise `threshold` or `min_volume`. If it misses quiet callers, lower `threshold`.

## Things to know

- Each 32 ms window is scored at once, in order. No queue builds up.
- The plugin reads PCM16, so it turns off μ-law and A-law passthrough from the caller.

## Subpaths

| Path | Contents |
|---|---|
| `.` | `SileroVADPlugin`, `SileroVadKernel`, `createSileroVadKernel` |
| `./workers` | The Workers build, if your bundler ignores the `workerd` condition |
| `./kernel` | `SileroVadKernel` only, for direct use |

## Rebuild the binary

Contributors need Rust with the `wasm32-unknown-unknown` target, and `wasm-opt`:

```bash
pnpm --filter @kuralle-syrinx/silero-vad build:wasm
```

## Documentation

- [Providers](https://syrinx.asyncdot.com/providers/overview/)
- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/silero-vad)

## License

MIT
