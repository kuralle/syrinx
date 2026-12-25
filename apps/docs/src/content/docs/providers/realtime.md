---
title: Realtime models
description: Use OpenAI Realtime, Gemini Live or Grok Voice as a native duplex front in Syrinx, with optional delegation to a reasoner.
---

A realtime model hears audio and speaks audio. `RealtimeBridge` connects one to a session. You need no STT, TTS or end-of-turn plugin.

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/realtime @kuralle-syrinx/ws
```

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { RealtimeBridge, fromOpenAIRealtime } from '@kuralle-syrinx/realtime';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

export function createSession(): VoiceAgentSession {
  const front = fromOpenAIRealtime({
    apiKey: process.env.OPENAI_API_KEY ?? '',
    socketFactory: createNodeWsSocket,
    model: 'gpt-realtime-2',
    voice: 'marin',
    instructions: 'You are a friendly receptionist. Keep replies short.',
    turnDetection: { type: 'semantic_vad' },
  });

  const session = new VoiceAgentSession({
    plugins: { realtime: {} },
    endpointingOwner: 'timer',
  });
  session.registerPlugin('realtime', new RealtimeBridge(front));
  return session;
}
```

Set `endpointingOwner: 'timer'`, because the model decides when a turn ends. On Cloudflare Workers, pass `createWorkersSocket` from `@kuralle-syrinx/ws/workers` as the `socketFactory`.

## Compare models

| | OpenAI Realtime | Gemini Live | Grok Voice |
|---|---|---|---|
| Factory | `fromOpenAIRealtime` | `fromGeminiLive` | `fromGrokRealtime` |
| Package | `@kuralle-syrinx/realtime` | `@kuralle-syrinx/realtime` | `@kuralle-syrinx/grok/realtime` |
| Default model | `gpt-realtime-2` | `gemini-3.1-flash-live-preview` | `grok-voice-latest` |
| Needs `socketFactory` | Yes | No | Yes |
| Cuts the model's memory to what was heard | Yes | No | No |
| Resumes a session after a drop | By replaying history | Yes, with a provider handle | By replaying history |

## Gemini Live

```ts
import { RealtimeBridge, fromGeminiLive } from '@kuralle-syrinx/realtime';

const front = fromGeminiLive({
  apiKey: process.env.GEMINI_API_KEY ?? '',
  systemInstruction: 'You are a friendly receptionist.',
  speechConfig: { voice: 'Kore', languageCode: 'en-US' },
  transcription: { input: true, output: true },
});

export const bridge = new RealtimeBridge(front);
```

Google ends each Live connection after a fixed time. Session resumption is on by default, so the adapter reconnects and keeps the conversation. Set `sessionResumption: false` to turn it off.

## Grok Voice

```ts
import { fromGrokRealtime } from '@kuralle-syrinx/grok/realtime';
import { RealtimeBridge } from '@kuralle-syrinx/realtime';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

const front = fromGrokRealtime({
  apiKey: process.env.XAI_API_KEY ?? '',
  socketFactory: createNodeWsSocket,
  instructions: 'You are a friendly receptionist.',
});

export const bridge = new RealtimeBridge(front);
```

## Two timelines in one conversation

In a cascade, the caller speaks and then the agent answers. A realtime model does not wait. The caller can start a new turn while the agent still answers the last one.

Syrinx therefore tracks two timelines:

| Timeline | ID | Packets |
|---|---|---|
| What the caller said | `turnId` | `user.turn_committed` |
| What the agent said | `responseId` | `assistant.response_started`, `assistant.response_completed`, `assistant.response_interrupted` |

An `exchangeId` links a response to the turn it answers.

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function logDuplex(session: VoiceAgentSession): void {
  session.bus.on('user.turn_committed', ({ turnId, exchangeId, text }) => {
    console.log('user', turnId, exchangeId, text);
  });
  session.bus.on('assistant.response_interrupted', ({ responseId, playedOutMs }) => {
    console.log('interrupted', responseId, playedOutMs);
  });
}
```

Only `RealtimeBridge` emits these packets. Use them for transcripts. Do not assume that user and assistant entries alternate.

## Delegate to your own reasoner

A realtime model speaks well but may lack your data and tools. Pass a reasoner as the second argument. The model then gets a tool that asks it.

```ts
import type { Reasoner } from '@kuralle-syrinx/core';
import { RealtimeBridge, type RealtimeAdapter } from '@kuralle-syrinx/realtime';

export const withKnowledge = (front: RealtimeAdapter, reasoner: Reasoner): RealtimeBridge =>
  new RealtimeBridge(front, reasoner, 'consult_knowledge', {
    delegateQueryArg: 'query',
    renderDirective: 'Tell the caller this in your own words.',
  });
```

Declare the same tool name in the adapter's `tools`. The full pattern is in [Talk and think at the same time](/guides/talking-thinking/).

## Bridge options

The fourth argument of `RealtimeBridge` accepts:

| Option | Meaning |
|---|---|
| `delegateQueryArg` | Tool argument that holds the question |
| `renderDirective` | Instruction sent to the model with the answer |
| `toolResultFormat` | `envelope` (default) sends JSON with instructions. `string` sends the plain answer |
| `contextProvider` | Supplies earlier messages to the reasoner |
| `onFrontToolCall` | Handles the model's other tools |
| `syrinxTurns` | Lets Syrinx, not the provider, decide turns |
| `textOnly` | Takes text from the model and speaks it with a `tts` plugin |
| `delegateBehavior` | Whether the model keeps talking during a delegate call |

If `onFrontToolCall` returns `undefined`, the bridge sends an empty result to the model.

## Use the model's words with your own voice

This is a half-cascade. The realtime model listens and writes text, and your TTS plugin speaks. Ask the model for text output, set `textOnly: true` and register a `tts` plugin.

Use it when you need a specific voice or language that the realtime model does not offer.

## Live translation

`createGeminiTranslateSession` translates speech as the caller speaks. It is a standalone session, not a plugin. You send audio in and receive audio in a callback.

```ts
import { createGeminiTranslateSession } from '@kuralle-syrinx/realtime';

export async function startTranslation(play: (pcm16: Uint8Array, sampleRateHz: number) => void) {
  return createGeminiTranslateSession({
    apiKey: process.env.GEMINI_API_KEY ?? '',
    targetLanguageCode: 'es',
    onAudio: play,
    onError: (cause) => console.error(cause),
  });
}
```

Call `sendAudio(pcm16)` on the result for each frame, and `close()` at the end.

## Related pages

- [Talk and think at the same time](/guides/talking-thinking/)
- [Failover and resilience](/guides/failover-and-resilience/)
- [Packets](/reference/packets/)
