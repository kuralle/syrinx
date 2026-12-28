---
title: Providers
description: Every Syrinx speech, voice, realtime, VAD and end-of-turn provider, with its package, class, runtime support and telephony passthrough formats.
---

A provider is a plugin that connects Syrinx to a model or service. You register it in a named slot, and you can replace it without changing the rest of your agent.

## Speech-to-text (slot `stt`)

| Provider | Package | Class | Native telephony input |
|---|---|---|---|
| Deepgram Nova | `@kuralle-syrinx/deepgram` | `DeepgramSTTPlugin` | μ-law, A-law |
| Deepgram Flux | `@kuralle-syrinx/deepgram` | `DeepgramFluxSTTPlugin` | μ-law, A-law |
| ElevenLabs Scribe | `@kuralle-syrinx/elevenlabs` | `ElevenLabsSTTPlugin` | μ-law |
| Google Speech-to-Text v2 | `@kuralle-syrinx/google` | `GoogleSTTPlugin` | None |
| Grok | `@kuralle-syrinx/grok` | `GrokSTTPlugin` | None |

See [Speech-to-text](/providers/stt/) for options.

## Text-to-speech (slot `tts`)

| Provider | Package | Class | Native telephony output |
|---|---|---|---|
| Cartesia | `@kuralle-syrinx/cartesia` | `CartesiaTTSPlugin` | μ-law, A-law |
| ElevenLabs | `@kuralle-syrinx/elevenlabs` | `ElevenLabsTTSPlugin` | μ-law, A-law |
| Deepgram Aura | `@kuralle-syrinx/deepgram` | `DeepgramTTSPlugin` | μ-law, A-law |
| Grok | `@kuralle-syrinx/grok` | `GrokTTSPlugin` | None |
| Gemini | `@kuralle-syrinx/gemini` | `GeminiTTSPlugin` | None |
| OpenAI and compatible servers | `@kuralle-syrinx/openai-tts` | `OpenAICompatibleTTSPlugin` | None |

See [Text-to-speech](/providers/tts/) for options.

## Realtime models (slot `realtime` or `bridge`)

One realtime model listens and speaks. It replaces STT, the LLM and TTS.

| Provider | Package | Factory |
|---|---|---|
| OpenAI Realtime | `@kuralle-syrinx/realtime` | `fromOpenAIRealtime` |
| Gemini Live | `@kuralle-syrinx/realtime` | `fromGeminiLive` |
| Gemini live translation | `@kuralle-syrinx/realtime` | `createGeminiTranslateSession` |
| Grok Voice | `@kuralle-syrinx/grok/realtime` | `fromGrokRealtime` |

See [Realtime models](/providers/realtime/).

## Reasoners (slot `bridge`)

A reasoner turns the user's words into a reply. `ReasoningBridge` from `@kuralle-syrinx/aisdk` runs any of them.

| Source | Package | Factory |
|---|---|---|
| Vercel AI SDK | `@kuralle-syrinx/aisdk` | `fromStreamText`, `fromAiSdkAgent` |
| Kuralle | `@kuralle-syrinx/kuralle` | `fromKuralleRuntime` |
| Mastra | `@kuralle-syrinx/mastra` | `fromMastraAgent` |

See [Reasoners](/reference/reasoner/).

## Voice activity and end of turn (slots `vad` and `eos`)

| Provider | Package | Class | Runs on Workers |
|---|---|---|---|
| Silero VAD | `@kuralle-syrinx/silero-vad` | `SileroVADPlugin` | Yes |
| Turn model (English) | `@kuralle-syrinx/turn-detector` | `TurnDetectorPlugin` | Yes |
| Voice activity projection | `@kuralle-syrinx/vap` | `VapInteractionPolicy` | Yes, from `/workers` |

To remove other voices before these plugins listen, see [Voice isolation](/guides/voice-isolation/).

### Silero VAD

`SileroVADPlugin` runs the Silero v5 model as pure WebAssembly with SIMD. The model weights are compiled into the module. There is nothing to download and no native dependency.

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { SileroVADPlugin } from '@kuralle-syrinx/silero-vad';

const session = new VoiceAgentSession({
  plugins: { vad: { sample_rate: 16000, threshold: 0.5, min_silence_duration_ms: 200 } },
});
session.registerPlugin('vad', new SileroVADPlugin());
```

| Key | Default | Meaning |
|---|---|---|
| `threshold` | `0.5` | Speech probability needed to count as speech |
| `min_silence_duration_ms` | `200` | Silence that ends speech |
| `speech_start_duration_ms` | `32` | Speech needed before it counts as started |
| `speech_pad_ms` | `80` | Padding around speech |
| `min_volume` | `0` | Ignore audio quieter than this |
| `sample_rate` | `16000` | Must be `16000` |

The VAD makes barge-in faster and more reliable. It reads PCM16, so it turns off inbound telephony passthrough.

### Turn model

`TurnDetectorPlugin` decides whether a pause ends the turn. Set `endpointingOwner: 'smart_turn'` on the session and `emit_eos_on_final: false` on the STT plugin. It needs the VAD.

The model listens to the whole call and scores the silence every 160 ms. It is compiled into the package as WebAssembly and runs on Node.js and Workers. It understands English. Raise `probability_threshold` from `0.17` to interrupt callers less and answer later.

## Run a provider on Workers

WebSocket providers open sockets with Node's `ws` by default. On Cloudflare Workers, pass a socket factory:

```ts
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';
import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';

export const stt = new DeepgramSTTPlugin(createWorkersSocket);
export const tts = new CartesiaTTSPlugin(createWorkersSocket);
```

Gemini TTS and OpenAI-compatible TTS use `fetch`, so they need no factory.

## Connect a provider Syrinx does not have

Implement the wire protocol only. Syrinx supplies connection, retry, replay, finalize timing and interruption handling.

| To add | Package | Implement | Then call |
|---|---|---|---|
| Streaming STT | `@kuralle-syrinx/stt-core` | `SttWireProtocol` | `startStreamingSttSession` |
| Streaming TTS | `@kuralle-syrinx/tts-core` | `WireProtocol` | `startStreamingTtsSession` |
| Realtime model | `@kuralle-syrinx/realtime` | `RealtimeAdapter` | `new RealtimeBridge(adapter)` |

If a realtime service copies the OpenAI protocol, use `createOpenAiCompatibleRealtimeAdapter` instead.

## Related pages

- [Failover and resilience](/guides/failover-and-resilience/)
- [Usage and pricing](/reference/usage-and-pricing/)
- [Architecture](/reference/architecture/)
