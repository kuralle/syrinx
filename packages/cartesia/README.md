# @kuralle-syrinx/cartesia

Cartesia streaming text-to-speech for [Syrinx](https://github.com/kuralle/syrinx) voice agents. It works on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/cartesia @kuralle-syrinx/core
```

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';

const session = new VoiceAgentSession({
  plugins: {
    tts: { api_key: process.env.CARTESIA_API_KEY, model_id: 'sonic-3', sample_rate: 16000 },
  },
});
session.registerPlugin('tts', new CartesiaTTSPlugin());
```

Add `stt` and `bridge` plugins to complete the agent. On Workers, use `new CartesiaTTSPlugin(createWorkersSocket)` with the factory from `@kuralle-syrinx/ws/workers`.

## Options

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Cartesia API key |
| `voice_id` | A Cartesia stock voice | Voice ID |
| `model_id` | `sonic-3` | Model name |
| `language` | `en` | Language code |
| `sample_rate` | `16000` | Output rate in Hz |
| `output_encoding` | `pcm_s16le` | Also `pcm_mulaw` and `pcm_alaw` |
| `add_timestamps` | `true` | Request word timestamps |
| `generation_config` | None | Speed, volume and emotion |

Word timestamps let Syrinx know exactly which words the caller heard before an interruption.

For phone calls, set `output_encoding: 'pcm_mulaw'` and `sample_rate: 8000` to avoid audio conversion.

## Documentation

- [Text-to-speech](https://syrinx.asyncdot.com/providers/tts/)
- [Codecs, DTMF and transfer](https://syrinx.asyncdot.com/telephony/codecs-dtmf-transfer/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/cartesia)

## License

MIT
