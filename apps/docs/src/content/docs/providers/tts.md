---
title: Text-to-speech
description: Configure Cartesia, ElevenLabs, Deepgram Aura, Grok, Gemini and OpenAI-compatible TTS in a Syrinx voice agent.
---

A text-to-speech (TTS) plugin goes in the `tts` slot. It receives `tts.text` packets and emits `tts.audio` packets.

Set its options in `plugins.tts`. Keys use `snake_case`.

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';

const session = new VoiceAgentSession({
  plugins: {
    tts: {
      api_key: process.env.CARTESIA_API_KEY,
      model_id: 'sonic-3',
      sample_rate: 16000,
    },
  },
});
session.registerPlugin('tts', new CartesiaTTSPlugin());
```

## Compare providers

| Provider | Streams text in | Word timestamps | μ-law and A-law output |
|---|---|---|---|
| Cartesia | Yes | Yes | Yes |
| ElevenLabs | Yes | Yes | Yes |
| Deepgram Aura | Yes | No | Yes |
| Grok | Yes | No | No |
| Gemini | No | No | No |
| OpenAI-compatible | No | No | No |

Word timestamps tell Syrinx exactly which words the caller heard before an interruption. Without them, Syrinx estimates from the audio length. The metric `heard_prefix.precision` shows which one you got.

## Cartesia

`CartesiaTTSPlugin` from `@kuralle-syrinx/cartesia`.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Cartesia API key |
| `voice_id` | A Cartesia stock voice | Voice ID |
| `model_id` | `sonic-3` | Model name |
| `language` | `en` | Language code |
| `sample_rate` | `16000` | Output rate in Hz |
| `output_encoding` | `pcm_s16le` | `pcm_s16le`, `pcm_mulaw` or `pcm_alaw` |
| `add_timestamps` | `true` | Request word timestamps |
| `generation_config` | None | Speed, volume and emotion |

## ElevenLabs

`ElevenLabsTTSPlugin` from `@kuralle-syrinx/elevenlabs`.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | ElevenLabs API key |
| `voice_id` | An ElevenLabs stock voice | Voice ID |
| `model_id` | `eleven_flash_v2_5` | Model name |
| `sample_rate` | `16000` | Output rate in Hz |
| `output_format` | `pcm_<sample_rate>` | Also `ulaw_8000` or `alaw_8000` |
| `voice_settings` | None | Stability, similarity and style |
| `language_code` | None | Force a language |
| `auto_mode` | `true` | Start speaking after each sentence. The default is `false` when `generation_config` has a `chunk_length_schedule` |
| `generation_config` | None | ElevenLabs generation settings, such as `chunk_length_schedule` |

The plugin always requests `sync_alignment=true`. ElevenLabs then returns character timing with the audio. Syrinx groups the characters into words and emits `tts.word_timestamps`.

## Deepgram Aura

`DeepgramTTSPlugin` from `@kuralle-syrinx/deepgram`. It uses the same `@kuralle-syrinx/tts-core` engine as Cartesia, ElevenLabs and Grok. Reconnection and interruption therefore work the same way.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Deepgram API key |
| `model` | `aura-2-thalia-en` | Voice model |
| `sample_rate` | `24000` | Output rate in Hz |
| `encoding` | `linear16` | `linear16`, `mulaw` or `alaw` |
| `flush_on_sentence` | `true` | Start speaking after each sentence. `false` waits for the whole reply |

Deepgram allows 20 `Flush` messages in 60 seconds on one connection. Syrinx uses up to 15 for sentences and keeps the rest for the ends of replies. Past that limit, new sentences wait until the reply is complete.

On a Worker, `workersAi(env.AI).aura()` from `@kuralle-syrinx/deepgram/workers-ai` runs Aura on Cloudflare, without an API key. Its default voice is `aura-luna-en`, an Aura-1 voice. In our tests there, 5 of 12 connections to Aura-2 made speech slower than it plays, so the caller heard gaps. None of 14 connections to Aura-1 did.

## Grok

`GrokTTSPlugin` from `@kuralle-syrinx/grok`.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | xAI API key |
| `voice_id` | `eve` | Voice name |
| `language` | `en` | Language code |
| `sample_rate` | `16000` | Output rate in Hz |

## Gemini

`GeminiTTSPlugin` from `@kuralle-syrinx/gemini`. It makes one request per text chunk, so it is slower to start than a streaming provider.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Gemini API key |
| `model` | `gemini-3.1-flash-tts-preview` | Model name |
| `voice_name` | `Kore` | Voice name |
| `instruction` | Empty | Style direction, such as "Speak warmly" |
| `language_code` | None | Force a language |
| `sample_rate` | `24000` | Output rate in Hz |
| `timeout_ms` | `45000` | Request timeout |

## OpenAI and compatible servers

`OpenAICompatibleTTSPlugin` from `@kuralle-syrinx/openai-tts`. It works with any server that implements `POST /audio/speech`.

| Key | Default | Meaning |
|---|---|---|
| `base_url` | `OPENAI_BASE_URL` | API base URL |
| `api_key` | `OPENAI_API_KEY` | API key |
| `model` | `gpt-4o-mini-tts` | Model name |
| `voice` | Set by you | Voice name |
| `source_sample_rate_hz` | `24000` | Rate the server returns |
| `sample_rate` | `16000` | Rate Syrinx sends on |
| `tempo` | `1.0` | Speaking speed from `0.5` to `1.5`, without pitch change |
| `extra_body` | None | Extra fields for the request body |

## Send telephone audio without conversion

Ask the provider for the carrier's format, and Syrinx forwards it unchanged.

| Provider | `mulaw@8000` | `alaw@8000` |
|---|---|---|
| Cartesia | `output_encoding: 'pcm_mulaw'`, `sample_rate: 8000` | `output_encoding: 'pcm_alaw'`, `sample_rate: 8000` |
| ElevenLabs | `output_format: 'ulaw_8000'`, `sample_rate: 8000` | `output_format: 'alaw_8000'`, `sample_rate: 8000` |
| Deepgram Aura | `encoding: 'mulaw'`, `sample_rate: 8000` | `encoding: 'alaw'`, `sample_rate: 8000` |

This is safe in every session. If something needs PCM16, such as a recorder or background audio, Syrinx decodes the audio first.

## Shared options

Cartesia, ElevenLabs, Deepgram and Grok all accept these keys:

| Key | Default | Meaning |
|---|---|---|
| `finish_timeout_ms` | `2000` | Provider silence, after the last text, that ends the reply |
| `replay_buffer_size` | `32` | Messages kept for replay after a reconnect |

## Interruptions

When the caller interrupts, Syrinx cancels the reply at the provider and drops any late audio. The conversation history keeps only the words the caller heard.

## Related pages

- [Providers](/providers/overview/)
- [Speech-to-text](/providers/stt/)
- [Failover and resilience](/guides/failover-and-resilience/)
