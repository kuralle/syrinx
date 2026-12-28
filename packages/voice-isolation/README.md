# @kuralle-syrinx/voice-isolation

Voice isolation for [Syrinx](https://github.com/kuralle/syrinx) voice agents. It keeps the caller's voice and removes a TV, other people and noise before the audio reaches voice detection, turn detection and speech-to-text.

It runs as WebAssembly on Node.js 22 and Cloudflare Workers. The model is compiled into the package, so there is nothing to download and no native dependency.

## Install

```bash
npm install @kuralle-syrinx/voice-isolation @kuralle-syrinx/core
```

## Use

Create one `VoiceIsolation` for each call:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { VoiceIsolation } from '@kuralle-syrinx/voice-isolation';

export const createSession = () =>
  new VoiceAgentSession({
    plugins: { stt: {}, vad: {}, eos: {}, bridge: {}, tts: {} },
    inboundProcessors: [new VoiceIsolation()],
  });
```

With `withVoice` on Cloudflare Workers, return it from `inboundProcessors: () => [new VoiceIsolation()]`. If your bundler does not use the `workerd` condition, import from `@kuralle-syrinx/voice-isolation/workers`.

Phone audio is converted to 16 kHz PCM16 for it. The session closes it when the call ends.

## What to expect

- **Delay:** 44 ms with 20 ms frames.
- **Cost on Cloudflare Workers:** about a fifth of a CPU core while someone speaks on a phone call, about a quarter on a wideband call, and almost nothing while the line is quiet.
- **Memory:** about 2 MB for the model, once per process, and about 0.15 MB for each call.
- **The caller is the nearest voice so far.** Until the caller has spoken, a TV in the room passes, and speech-to-text can hear its words.
- **A second person who speaks into the same phone** is not background. That voice passes.
- **Recordings** made by the session contain the cleaned audio.
- On a quiet line it does not help, and speech-to-text can miss a word now and then. Use it where background voices are a problem.

## Model license

The model is [Nearfield](https://github.com/ground-state-foundry/nearfield) v2.3.1 by Ground State Foundry, under the Apache License 2.0. See `wasm/LICENSE` and `wasm/NOTICE`. The weights are rounded to 8 bits. The code that runs them is a rewrite in Rust.

## Documentation

- [Voice isolation](https://syrinx.asyncdot.com/guides/voice-isolation/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/voice-isolation)

## License

MIT for the code. Apache-2.0 for the model.
