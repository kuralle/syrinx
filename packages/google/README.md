# @kuralle-syrinx/google

Google Cloud Speech-to-Text v2 for [Syrinx](https://github.com/kuralle/syrinx) voice agents. It works on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/google @kuralle-syrinx/core
```

You need a Google Cloud project with the Speech-to-Text API turned on, its project ID and an API key.

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { GoogleSTTPlugin } from '@kuralle-syrinx/google';

const session = new VoiceAgentSession({
  plugins: {
    stt: {
      api_key: process.env.GOOGLE_API_KEY,
      project_id: process.env.GOOGLE_CLOUD_PROJECT,
      language: 'en-US',
    },
  },
  endpointingOwner: 'provider_stt',
});
session.registerPlugin('stt', new GoogleSTTPlugin());
```

Add `bridge` and `tts` plugins to complete the agent. On Workers, use `new GoogleSTTPlugin(createWorkersSocket)` with the factory from `@kuralle-syrinx/ws/workers`.

## Options

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Google Cloud API key |
| `project_id` | Required | Google Cloud project ID |
| `language` | `en-US` | Language code |
| `language_codes` | None | Several candidate languages |
| `model` | `latest_long` | Also `latest_short` and `chirp_2` |
| `location` | `global` | Recogniser region |
| `recognizer` | `_` | Recogniser ID |
| `sample_rate` | `16000` | Input rate in Hz |
| `confidence_threshold` | `0` | Drop results below this confidence |
| `emit_eos_on_final` | `true` | End the turn on a final result |

## Documentation

- [Speech-to-text](https://syrinx.asyncdot.com/providers/stt/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/google)

## License

MIT
