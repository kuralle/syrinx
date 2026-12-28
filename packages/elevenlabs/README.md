# @kuralle-syrinx/elevenlabs

ElevenLabs text-to-speech and Scribe speech-to-text for [Syrinx](https://github.com/kuralle/syrinx) voice agents. They work on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/elevenlabs @kuralle-syrinx/core
```

| Class | Slot | Default model |
|---|---|---|
| `ElevenLabsTTSPlugin` | `tts` | `eleven_flash_v2_5` |
| `ElevenLabsSTTPlugin` | `stt` | `scribe_v2_realtime` |

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { ElevenLabsSTTPlugin, ElevenLabsTTSPlugin } from '@kuralle-syrinx/elevenlabs';

const session = new VoiceAgentSession({
  plugins: {
    stt: { api_key: process.env.ELEVENLABS_API_KEY, commit_strategy: 'vad' },
    tts: { api_key: process.env.ELEVENLABS_API_KEY, voice_id: process.env.ELEVENLABS_VOICE_ID },
  },
  endpointingOwner: 'provider_stt',
});
session.registerPlugin('stt', new ElevenLabsSTTPlugin());
session.registerPlugin('tts', new ElevenLabsTTSPlugin());
```

Add a `bridge` plugin to complete the agent. On Workers, pass `createWorkersSocket` from `@kuralle-syrinx/ws/workers` to each constructor.

## Text-to-speech options

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | ElevenLabs API key |
| `voice_id` | An ElevenLabs stock voice | Voice ID |
| `model_id` | `eleven_flash_v2_5` | Model name |
| `output_format` | `pcm_<sample_rate>` | Also `ulaw_8000` and `alaw_8000` |
| `voice_settings` | None | Stability, similarity and style |
| `language_code` | None | Force a language |
| `auto_mode` | `true` | Start speaking after each sentence. The default is `false` when `generation_config` has a `chunk_length_schedule` |

The plugin always requests `sync_alignment=true` and emits `tts.word_timestamps`. Syrinx uses them to know which words the caller heard before an interruption.

## Speech-to-text options

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | ElevenLabs API key |
| `model` | `scribe_v2_realtime` | Model name |
| `language` | Detected | Language code |
| `audio_format` | `pcm_16000` | Also `ulaw_8000`. A-law is refused |
| `commit_strategy` | `manual` | `manual` or `vad` |

With `manual`, register a VAD plugin so that Syrinx knows when to commit. With `vad`, ElevenLabs decides.

## Subpaths

`@kuralle-syrinx/elevenlabs/stt` and `@kuralle-syrinx/elevenlabs/tts` export each side separately.

## Documentation

- [Text-to-speech](https://syrinx.asyncdot.com/providers/tts/)
- [Speech-to-text](https://syrinx.asyncdot.com/providers/stt/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/elevenlabs)

## License

MIT
