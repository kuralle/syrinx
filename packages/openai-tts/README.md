# @kuralle-syrinx/openai-tts

Text-to-speech for [Syrinx](https://github.com/kuralle/syrinx) voice agents from OpenAI, or from any server with a compatible `POST /audio/speech` endpoint. It works on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/openai-tts @kuralle-syrinx/core
```

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { OpenAICompatibleTTSPlugin } from '@kuralle-syrinx/openai-tts';

const session = new VoiceAgentSession({
  plugins: {
    tts: {
      base_url: 'https://api.openai.com/v1',
      api_key: process.env.OPENAI_API_KEY,
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
    },
  },
});
session.registerPlugin('tts', new OpenAICompatibleTTSPlugin());
```

Add `stt` and `bridge` plugins to complete the agent. To use your own server, change `base_url`, `model` and `voice`.

## Options

| Key | Default | Meaning |
|---|---|---|
| `base_url` | `OPENAI_BASE_URL` | API base URL |
| `api_key` | `OPENAI_API_KEY` | API key |
| `model` | `gpt-4o-mini-tts` | Model name |
| `voice` | None | Voice name |
| `response_format` | `pcm` | Audio format to request |
| `source_sample_rate_hz` | `24000` | Rate that the server returns |
| `sample_rate` | `16000` | Rate that Syrinx sends on |
| `tempo` | `1.0` | Speaking speed from `0.5` to `1.5` |
| `extra_body` | None | Extra fields for the request body |

`tempo` changes speed without changing pitch. It uses `WsolaTimeStretch`, which this package also exports.

If your server returns another sample rate, set `source_sample_rate_hz`. A wrong value makes speech too fast or too slow.

## Documentation

- [Text-to-speech](https://syrinx.asyncdot.com/providers/tts/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/openai-tts)

## License

MIT
