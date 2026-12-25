# @kuralle-syrinx/gemini

Gemini text-to-speech for [Syrinx](https://github.com/kuralle/syrinx) voice agents. It works on Node.js 22 and Cloudflare Workers.

For Gemini Live, the speech-to-speech model, use `fromGeminiLive` from `@kuralle-syrinx/realtime`.

## Install

```bash
npm install @kuralle-syrinx/gemini @kuralle-syrinx/core
```

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { GeminiTTSPlugin } from '@kuralle-syrinx/gemini';

const session = new VoiceAgentSession({
  plugins: {
    tts: { api_key: process.env.GEMINI_API_KEY, voice_name: 'Kore', instruction: 'Speak warmly.' },
  },
});
session.registerPlugin('tts', new GeminiTTSPlugin());
```

Add `stt` and `bridge` plugins to complete the agent.

## Options

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Gemini API key |
| `model` | `gemini-3.1-flash-tts-preview` | Model name |
| `voice_name` | `Kore` | Voice name |
| `instruction` | Empty | How to speak |
| `language_code` | None | Force a language |
| `sample_rate` | `24000` | Output rate in Hz |
| `timeout_ms` | `45000` | Request timeout |

The plugin makes one request for each piece of text. It starts more slowly than a streaming provider such as Cartesia.

## Documentation

- [Text-to-speech](https://syrinx.asyncdot.com/providers/tts/)
- [Realtime models](https://syrinx.asyncdot.com/providers/realtime/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/gemini)

## License

MIT
