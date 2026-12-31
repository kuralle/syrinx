---
title: Speech-to-text
description: Configure Deepgram Nova, Deepgram Flux, ElevenLabs Scribe, Google Speech-to-Text v2 and Grok STT in a Syrinx voice agent.
---

A speech-to-text (STT) plugin goes in the `stt` slot. It receives caller audio and emits `stt.interim` and `stt.result` packets.

Set its options in `plugins.stt`. Keys use `snake_case`.

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';

const session = new VoiceAgentSession({
  plugins: {
    stt: {
      api_key: process.env.DEEPGRAM_API_KEY,
      model: 'nova-3',
      language: 'en-US',
      sample_rate: 16000,
    },
  },
  endpointingOwner: 'provider_stt',
});
session.registerPlugin('stt', new DeepgramSTTPlugin());
```

## Choose who ends the turn

Exactly one component must decide that the caller has finished.

| `endpointingOwner` | Who decides | STT setting |
|---|---|---|
| `provider_stt` | The STT provider | `emit_eos_on_final: true` (the default) |
| `smart_turn` | A plugin in the `eos` slot | `emit_eos_on_final: false` |
| `timer` | A silence timer after VAD speech end | `emit_eos_on_final: false` |

If two components decide, callers are cut off or answered twice.

## Deepgram Nova

`DeepgramSTTPlugin` from `@kuralle-syrinx/deepgram`. A general-purpose streaming recogniser.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Deepgram API key |
| `model` | `nova-3` | Model name |
| `language` | `en-US` | Language code |
| `sample_rate` | `16000` | Input rate in Hz |
| `encoding` | `linear16` | `linear16`, `mulaw` or `alaw` |
| `endpointing` | `300` | Silence in ms before Deepgram ends an utterance |
| `keyterm` | None | Words to favour, such as product names |
| `smart_format` | `true` | Format numbers, dates and punctuation |
| `interim_results` | `true` | Emit partial transcripts |
| `utterance_end_ms` | `1000` | Gap after the last word that ends the turn when noise hides the silence. `0` turns it off. Not sent when another component ends the turn |
| `confidence_threshold` | `0` | Drop results below this confidence |
| `finalize_on_speech_final` | `true` | Treat `speech_final` as the end of the utterance |
| `provider_finalize_timeout_ms` | `1200` | Wait for the final result after a finalize request |
| `keep_alive_interval_ms` | `3000` | Keep-alive interval |
| `endpoint_url` | Deepgram's API | Self-hosted or regional endpoint |
| `query_params` | None | Extra Deepgram query parameters |

## Deepgram Flux

`DeepgramFluxSTTPlugin` from `@kuralle-syrinx/deepgram`. Flux detects the end of a turn inside the speech model. It needs no separate end-of-turn plugin.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Deepgram API key |
| `model` | `flux-general-en` | Model name |
| `sample_rate` | `16000` | Input rate in Hz |
| `encoding` | `linear16` | `linear16`, `mulaw` or `alaw` |
| `eot_threshold` | `0.7` | Confidence needed to end the turn |
| `eager_eot_threshold` | Off | Lower confidence that starts a reply early |
| `eot_timeout_ms` | `5000` | Silence that always ends the turn |
| `speech_started_events` | `true` | Emit speech-start events for barge-in |
| `keyterm` | None | Words to favour |
| `language_hint` | None | Language hints for multilingual models |

In noise, Flux can hear a single word and still not report that a turn started. With a `vad` plugin, Syrinx takes that word as the caller's turn 0.7 seconds after the sound ends. A word without a matching sound is treated as noise. Without a `vad` plugin, such words are lost.

Set `eager_eot_threshold` together with `speculative: true` on `ReasoningBridge`. The reply then starts before the turn is certain, and is discarded if the caller continues.

## Deepgram on Cloudflare Workers AI

On a Worker, `workersAi(env.AI)` runs Nova and Flux on Cloudflare. You need the `AI` binding, but no Deepgram account and no API key:

```ts
import { workersAi } from '@kuralle-syrinx/deepgram/workers-ai';

stt: (env) => workersAi(env.AI).flux({ keyterm: 'Rosewood' }),
endpointingOwner: 'provider_stt',
```

`nova` and `flux` take the keys above, without `api_key`. Workers AI accepts one `keyterm`.

For the language model on Workers AI, use [`createAI` from `agents/models/ai-sdk`](https://developers.cloudflare.com/agents/models/ai-sdk/), not the deprecated `workers-ai-provider`:

```ts
const model = createAI({ binding: env.AI, collectLog: false })("@cf/google/gemma-4-26b-a4b-it");
```

- **Overlapping calls:** in Workers runtimes from before 25 December 2026, two calls on `env.AI` at the same time could [mix up their options](https://github.com/cloudflare/workerd/issues/8203). A reply could come back empty when a speech connection opened during it. Syrinx and `createAI` ask for responses in a way that is safe on every version.
- **Logs:** `createAI` sends requests through AI Gateway, which can store them. `collectLog: false` keeps the words of a call out of its logs.

## ElevenLabs Scribe

`ElevenLabsSTTPlugin` from `@kuralle-syrinx/elevenlabs`.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | ElevenLabs API key |
| `model` | `scribe_v2_realtime` | Model name |
| `language` | Detected | Language code |
| `sample_rate` | `16000` | Input rate in Hz |
| `audio_format` | `pcm_16000` | `pcm_16000` or `ulaw_8000`. A-law is refused |
| `commit_strategy` | `manual` | `manual` or `vad` |

With `manual`, Syrinx tells the provider when to commit, so you need a VAD in the `vad` slot. With `vad`, ElevenLabs commits after its own silence detection.

## Google Speech-to-Text v2

`GoogleSTTPlugin` from `@kuralle-syrinx/google`.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | Google Cloud API key |
| `project_id` | Required | Google Cloud project ID |
| `language` | `en-US` | Language code |
| `language_codes` | None | Several candidate languages |
| `model` | `latest_long` | `latest_long`, `latest_short` or `chirp_2` |
| `location` | `global` | Recogniser region |
| `recognizer` | `_` | Recogniser ID |
| `sample_rate` | `16000` | Input rate in Hz |
| `enable_automatic_punctuation` | `true` | Add punctuation |
| `confidence_threshold` | `0` | Drop results below this confidence |

## Grok

`GrokSTTPlugin` from `@kuralle-syrinx/grok`.

| Key | Default | Meaning |
|---|---|---|
| `api_key` | Required | xAI API key |
| `language` | `en` | Language code |
| `sample_rate` | `16000` | Input rate in Hz |
| `endpointing` | `10` | Silence in ms before an utterance ends |
| `smart_turn` | Off | Grok's own turn detection |
| `keyterm` | None | Words to favour |
| `diarize` | `false` | Label speakers |

Grok STT accepts PCM16 only.

## Send telephone audio without conversion

Phone carriers send 8 kHz μ-law or A-law. Deepgram and ElevenLabs accept those formats directly. Syrinx then forwards each frame without decoding or resampling it.

Set the STT plugin to the carrier's format:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';

const session = new VoiceAgentSession({
  plugins: {
    stt: {
      api_key: process.env.DEEPGRAM_API_KEY,
      encoding: 'mulaw',
      sample_rate: 8000,
    },
  },
  endpointingOwner: 'provider_stt',
});
session.registerPlugin('stt', new DeepgramSTTPlugin());
```

| Provider | `mulaw@8000` | `alaw@8000` |
|---|---|---|
| Deepgram Nova and Flux | `encoding: 'mulaw'` | `encoding: 'alaw'` |
| ElevenLabs | `audio_format: 'ulaw_8000'` | Not supported |
| Google | Not supported | Not supported |
| Grok | Not supported | Not supported |

Use this only when nothing else in the session needs PCM16. Silero VAD, a recorder and inbound audio processors all need PCM16 and turn passthrough off. The STT plugin would then receive PCM16 while it is configured for μ-law. Keep `linear16` in those sessions.

See [Codecs, DTMF and transfer](/telephony/codecs-dtmf-transfer/) for the full rules.

## Change settings during a call

Deepgram Nova and Flux accept new key terms and thresholds mid-call. See [Reconfigure STT](/reference/stt-reconfigure/).

## Reconnection

Every STT plugin reconnects after a dropped socket and replays the audio it had not finished. `replay_buffer_size` sets how many frames it keeps. The default is `64`.

When a plugin cannot recover, use [SttFailoverPool](/guides/failover-and-resilience/) to switch provider.

## Related pages

- [Providers](/providers/overview/)
- [Text-to-speech](/providers/tts/)
- [Build a voice agent](/guides/building-a-voice-agent/)
