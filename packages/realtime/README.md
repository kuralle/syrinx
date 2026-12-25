# @kuralle-syrinx/realtime

Runs speech-to-speech models in [Syrinx](https://github.com/kuralle/syrinx) voice agents: OpenAI Realtime, Gemini Live and any service with an OpenAI-compatible realtime API. It works on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/realtime @kuralle-syrinx/core @kuralle-syrinx/ws
```

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { RealtimeBridge, fromOpenAIRealtime } from '@kuralle-syrinx/realtime';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

const front = fromOpenAIRealtime({
  apiKey: process.env.OPENAI_API_KEY ?? '',
  socketFactory: createNodeWsSocket,
  instructions: 'You are a helpful voice assistant. Keep replies short.',
});

const session = new VoiceAgentSession({
  plugins: { realtime: {} },
  endpointingOwner: 'timer',
});
session.registerPlugin('realtime', new RealtimeBridge(front));
```

Set `endpointingOwner: 'timer'`, because the model decides when a turn ends. On Workers, pass `createWorkersSocket` from `@kuralle-syrinx/ws/workers` as the `socketFactory`.

## Adapters

| Function | Service | Default model |
|---|---|---|
| `fromOpenAIRealtime` | OpenAI Realtime | `gpt-realtime-2` |
| `fromGeminiLive` | Gemini Live | `gemini-3.1-flash-live-preview` |
| `createOpenAiCompatibleRealtimeAdapter` | Any OpenAI-compatible service | Set by you |
| `createGeminiTranslateSession` | Gemini live translation, as a standalone session | `gemini-3.5-live-translate-preview` |

`fromGeminiLive` takes no `socketFactory`. For Grok, use `fromGrokRealtime` from `@kuralle-syrinx/grok/realtime`.

## Delegate to your own agent

Pass a `Reasoner` as the second argument. The model can then ask it for facts through a tool, and keep talking while it waits.

```ts
import type { Reasoner } from '@kuralle-syrinx/core';
import { RealtimeBridge, fromOpenAIRealtime } from '@kuralle-syrinx/realtime';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

export function createBridge(reasoner: Reasoner): RealtimeBridge {
  const front = fromOpenAIRealtime({
    apiKey: process.env.OPENAI_API_KEY ?? '',
    socketFactory: createNodeWsSocket,
    tools: [{
      name: 'consult_knowledge',
      description: 'Look up facts about the business.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    }],
  });
  return new RealtimeBridge(front, reasoner, 'consult_knowledge', { delegateQueryArg: 'query' });
}
```

The tool name must match the third argument.

## Two timelines

The caller can speak while the model still answers. `RealtimeBridge` therefore tracks two timelines and emits these packets:

| Packet | ID |
|---|---|
| `user.turn_committed` | `turnId` |
| `assistant.response_started`, `assistant.response_completed`, `assistant.response_interrupted` | `responseId` |

`exchangeId` links a response to the turn it answers.

## Connect another service

Implement `RealtimeAdapter` and pass it to `RealtimeBridge`. It has methods to open, send audio, cancel a response, return a tool result and close. It reports back through an async iterable of events.

## Documentation

- [Realtime models](https://syrinx.asyncdot.com/providers/realtime/)
- [Talk and think at the same time](https://syrinx.asyncdot.com/guides/talking-thinking/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/realtime)

## License

MIT
