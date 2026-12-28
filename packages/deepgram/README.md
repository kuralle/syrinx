# @kuralle-syrinx/deepgram

Deepgram speech-to-text and text-to-speech plugins for [Syrinx](https://github.com/kuralle/syrinx) voice agents. They work on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/deepgram @kuralle-syrinx/core
```

| Class | Slot | Default model |
|---|---|---|
| `DeepgramSTTPlugin` | `stt` | `nova-3` |
| `DeepgramFluxSTTPlugin` | `stt` | `flux-general-en`, with built-in end-of-turn detection |
| `DeepgramTTSPlugin` | `tts` | `aura-2-thalia-en` |

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from '@kuralle-syrinx/deepgram';

const session = new VoiceAgentSession({
  plugins: {
    stt: { api_key: process.env.DEEPGRAM_API_KEY, model: 'nova-3', sample_rate: 16000 },
    tts: { api_key: process.env.DEEPGRAM_API_KEY, sample_rate: 24000 },
  },
  endpointingOwner: 'provider_stt',
});
session.registerPlugin('stt', new DeepgramSTTPlugin());
session.registerPlugin('tts', new DeepgramTTSPlugin());
```

Add a `bridge` plugin to complete the agent. On Workers, pass `createWorkersSocket` from `@kuralle-syrinx/ws/workers` to each constructor.

## Main options

| Class | Key | Default |
|---|---|---|
| All | `api_key` | Required |
| All | `encoding` | `linear16`. Also `mulaw` and `alaw` |
| Nova | `language` | `en-US` |
| Nova | `endpointing` | `300` ms |
| Nova and Flux | `keyterm` | None |
| Flux | `eot_threshold` | `0.7` |
| Flux | `eager_eot_threshold` | Off |
| Flux | `eot_timeout_ms` | `5000` |
| TTS | `flush_on_sentence` | `true`. Starts speaking after each sentence |

With `encoding: 'mulaw'` or `'alaw'` and `sample_rate: 8000`, phone audio reaches Deepgram without conversion.

Both STT classes accept `stt.reconfigure` packets, so you can change key terms during a call.

## Use Cloudflare Workers AI

Workers AI hosts the same Deepgram models. On a Worker you need no Deepgram account and no API key, only the `AI` binding:

```ts
import { workersAi } from '@kuralle-syrinx/deepgram/workers-ai';

stt: (env) => workersAi(env.AI).flux({ keyterm: 'Rosewood' }),
endpointingOwner: 'provider_stt',
tts: (env) => workersAi(env.AI).aura({ sample_rate: 24000 }),
```

`nova`, `flux` and `aura` take the options above, without `api_key`. They return what `withVoice` expects for `stt` and `tts`.

- **Voices:** the default is `aura-luna-en`, an Aura-1 voice. In our tests on Workers AI, 5 of 12 connections to Aura-2 made speech slower than it plays, so the caller heard gaps. None of 14 connections to Aura-1 did.
- **Key terms:** Workers AI accepts one `keyterm`.

## Subpaths

`@kuralle-syrinx/deepgram/stt` and `@kuralle-syrinx/deepgram/tts` export each side separately. `@kuralle-syrinx/deepgram/workers-ai` exports `workersAi`.

## Documentation

- [Speech-to-text](https://syrinx.asyncdot.com/providers/stt/)
- [Text-to-speech](https://syrinx.asyncdot.com/providers/tts/)
- [Reconfigure STT](https://syrinx.asyncdot.com/reference/stt-reconfigure/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/deepgram)

## License

MIT
