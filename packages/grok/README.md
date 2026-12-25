# @kuralle-syrinx/grok

xAI Grok speech-to-text, text-to-speech and realtime voice for [Syrinx](https://github.com/kuralle/syrinx) voice agents. They work on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/grok @kuralle-syrinx/core @kuralle-syrinx/realtime @kuralle-syrinx/ws
```

| Export | Import path | Slot |
|---|---|---|
| `GrokSTTPlugin` | `@kuralle-syrinx/grok/stt` | `stt` |
| `GrokTTSPlugin` | `@kuralle-syrinx/grok/tts` | `tts` |
| `fromGrokRealtime` | `@kuralle-syrinx/grok/realtime` | `realtime`, inside `RealtimeBridge` |

The package root exports all three.

## Use a realtime model

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { fromGrokRealtime } from '@kuralle-syrinx/grok/realtime';
import { RealtimeBridge } from '@kuralle-syrinx/realtime';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

const front = fromGrokRealtime({
  apiKey: process.env.XAI_API_KEY ?? '',
  socketFactory: createNodeWsSocket,
  instructions: 'You are a helpful voice assistant. Keep replies short.',
});

const session = new VoiceAgentSession({
  plugins: { realtime: {} },
  endpointingOwner: 'timer',
});
session.registerPlugin('realtime', new RealtimeBridge(front));
```

On Workers, pass `createWorkersSocket` from `@kuralle-syrinx/ws/workers` as the `socketFactory`.

## Use speech-to-text and text-to-speech

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { GrokSTTPlugin, GrokTTSPlugin } from '@kuralle-syrinx/grok';

const session = new VoiceAgentSession({
  plugins: {
    stt: { api_key: process.env.XAI_API_KEY, language: 'en' },
    tts: { api_key: process.env.XAI_API_KEY, voice_id: 'eve' },
  },
  endpointingOwner: 'provider_stt',
});
session.registerPlugin('stt', new GrokSTTPlugin());
session.registerPlugin('tts', new GrokTTSPlugin());
```

Add a `bridge` plugin to complete the agent.

## Options

| Class | Key | Default |
|---|---|---|
| Both | `api_key` | Required |
| Both | `language` | `en` |
| STT | `endpointing` | `10` ms |
| STT | `smart_turn` | Off |
| STT | `keyterm` | None |
| STT | `diarize` | `false` |
| TTS | `voice_id` | `eve` |
| TTS | `sample_rate` | `16000` |

Both plugins use PCM16. They do not support μ-law or A-law passthrough. The default price catalogue has no Grok prices.

## Documentation

- [Realtime models](https://syrinx.asyncdot.com/providers/realtime/)
- [Speech-to-text](https://syrinx.asyncdot.com/providers/stt/)
- [Text-to-speech](https://syrinx.asyncdot.com/providers/tts/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/grok)

## License

MIT
