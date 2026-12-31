---
title: Build a voice agent
description: Wire a cascade, realtime or half-cascade pipeline with Syrinx, then add tools, turn detection and your own agent framework.
---

This guide has a recipe for each common setup. If you have not built an agent yet, start with the [Quickstart](/getting-started/quickstart/).

Every recipe returns a `VoiceAgentSession` that has not started. A Syrinx transport starts it. If you run a session yourself, register every plugin, then call `await session.start()` once.

## Build a cascade

A cascade needs plugins in three slots: `stt`, `bridge` and `tts`.

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/deepgram @kuralle-syrinx/cartesia \
  @kuralle-syrinx/aisdk ai @ai-sdk/openai
```

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';
import { ReasoningBridge, fromStreamText } from '@kuralle-syrinx/aisdk';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

export function createAgent(): VoiceAgentSession {
  const session = new VoiceAgentSession({
    plugins: {
      stt: { api_key: process.env.DEEPGRAM_API_KEY, model: 'nova-3', sample_rate: 16000 },
      bridge: { max_history_turns: 12 },
      tts: { api_key: process.env.CARTESIA_API_KEY, sample_rate: 16000 },
    },
    endpointingOwner: 'provider_stt',
  });
  session.registerPlugin('stt', new DeepgramSTTPlugin());
  session.registerPlugin('bridge', new ReasoningBridge(fromStreamText({
    model: openai('gpt-4.1-mini'),
    system: 'You are a helpful voice assistant. Keep your replies short.',
  })));
  session.registerPlugin('tts', new CartesiaTTSPlugin());
  return session;
}
```

## Add tools

Define tools with the AI SDK and pass them to `fromStreamText`. Set `stopWhen` so the model can speak after a tool call.

```ts
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { createOpenAI } from '@ai-sdk/openai';
import { stepCountIs, tool } from 'ai';
import { z } from 'zod';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

const lookupOrder = tool({
  description: 'Look up an order by its ID',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
});

export const reasoner = fromStreamText({
  model: openai('gpt-4.1-mini'),
  system: 'You help callers track orders.',
  tools: { lookupOrder },
  stopWhen: stepCountIs(3),
});
```

The session emits `agent_tool_call` and `agent_tool_result` events for each call.

### When the caller makes a sound while the agent speaks

People say "mhm" or cough while they listen. The agent should go on. When they really start to talk, it should stop.

With a `vad` plugin, Syrinx measures how long the caller's sound lasts, in any language:

| The caller's sound | What happens |
|---|---|
| 0.4 seconds or longer in total | The agent stops and listens |
| Shorter, with more than a second of the reply left | The agent goes on. The words are kept and join the caller's next turn. If the caller says nothing more for 2 seconds after the reply, the words become their turn |
| Shorter, with less than a second left | The words are the caller's turn |

Change the 0.4 seconds with `minInterruptionMs` in the session options. A lower value stops the agent sooner, but also for more "mhm". Without a `vad` plugin, Syrinx cannot measure the sound, so any recognised word stops the agent.

### When the caller interrupts a tool

A tool that has started finishes, even if the caller talks over the reply. The next turn waits for its result and sees it in the history. So a caller who says "Hello, are you there?" during a refund does not get a second refund.

A tool that only reads can stop at once, so that the next answer comes sooner. Name it in `interruptibleTools`, and pass the tool's `abortSignal` on to `fetch`:

```ts
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { stepCountIs, tool } from 'ai';
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';

const searchCatalogue = tool({
  description: 'Search the catalogue',
  inputSchema: z.object({ query: z.string() }),
  execute: async ({ query }, { abortSignal }) => {
    const url = `https://shop.example.com/search?q=${encodeURIComponent(query)}`;
    return await (await fetch(url, { signal: abortSignal })).text();
  },
});

export const reasoner = fromStreamText({
  model: openai('gpt-4.1-mini'),
  tools: { searchCatalogue },
  interruptibleTools: ['searchCatalogue'],
  stopWhen: stepCountIs(3),
});
```

`fromAiSdkAgent`, `fromStreamFactory` and `fromMastraAgent` take `{ interruptibleTools }` as the second argument. In Kuralle, set `interruptible: true` on the tool.

The next turn waits at most `timeout_ms` of the `bridge` plugin, which is 30 seconds by default. After that, the model is told that the outcome is unknown and that it must check before it tries again. If your server stops, that memory is gone, so give every payment or order an idempotency key as well.

## Use your own agent framework

Anything that implements `Reasoner` can drive the `bridge` slot.

| Framework | Package | Adapter |
|---|---|---|
| Vercel AI SDK model | `@kuralle-syrinx/aisdk` | `fromStreamText(config)` |
| Vercel AI SDK agent | `@kuralle-syrinx/aisdk` | `fromAiSdkAgent(agent)` |
| Mastra | `@kuralle-syrinx/mastra` | `fromMastraAgent(agent)` |
| Kuralle | `@kuralle-syrinx/kuralle` | `fromKuralleRuntime(runtime, { sessionId })` |

For example, with a Kuralle runtime:

```ts
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';
import { fromKuralleRuntime } from '@kuralle-syrinx/kuralle';
import { createRuntime, defineAgent, MemoryStore } from '@kuralle-agents/core';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

const runtime = createRuntime({
  agents: [defineAgent({
    id: 'assistant',
    model: openai('gpt-4.1-mini'),
    instructions: 'You are a helpful voice assistant. Keep your replies short.',
  })],
  defaultAgentId: 'assistant',
  sessionStore: new MemoryStore(),
});

export const createBridge = (sessionId: string) =>
  new ReasoningBridge(fromKuralleRuntime(runtime, { sessionId }));
```

Create the runtime once per process. Create the bridge once per conversation. To write your own adapter, see the [Reasoner reference](/reference/reasoner/).

## Improve turn detection

### Use Deepgram Flux

Flux decides that a turn ended from what the caller said. It needs no local model, so it also works on Cloudflare Workers. Replace `DeepgramSTTPlugin` with `DeepgramFluxSTTPlugin` and keep `endpointingOwner: 'provider_stt'`.

### Use the built-in turn model

`TurnDetectorPlugin` from `@kuralle-syrinx/turn-detector` runs an English turn model on Node.js and Cloudflare Workers. Add Silero VAD and set the owner to `'smart_turn'`.

This example shows only the turn-detection plugins. Add the `stt`, `bridge` and `tts` plugins from [Build a cascade](#build-a-cascade).

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { SileroVADPlugin } from '@kuralle-syrinx/silero-vad';
import { TurnDetectorPlugin } from '@kuralle-syrinx/turn-detector';

const session = new VoiceAgentSession({
  plugins: { stt: {}, vad: { threshold: 0.5 }, eos: {}, bridge: {}, tts: {} },
  endpointingOwner: 'smart_turn',
});
session.registerPlugin('vad', new SileroVADPlugin());
session.registerPlugin('eos', new TurnDetectorPlugin());
```

### Let the model judge unfinished turns

Turn-completion tagging adds an instruction to the system prompt. When the caller stops mid-sentence, Syrinx holds the reply and joins the next words to the turn.

```ts
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';
import type { Reasoner } from '@kuralle-syrinx/core';

export const createBridge = (reasoner: Reasoner) =>
  new ReasoningBridge(reasoner, {
    turnCompletionTagging: { enabled: true, shortWaitMs: 5000, longWaitMs: 10000 },
  });
```

## Use a realtime model

A realtime model replaces the STT, reasoner and TTS stages. Register a `RealtimeBridge` and set `endpointingOwner: 'timer'`, because the model owns turn detection.

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { RealtimeBridge, fromOpenAIRealtime } from '@kuralle-syrinx/realtime';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

export function createRealtimeAgent(): VoiceAgentSession {
  const front = fromOpenAIRealtime({
    apiKey: process.env.OPENAI_API_KEY ?? '',
    socketFactory: createNodeWsSocket,
    instructions: 'You are a helpful voice assistant. Keep your replies short.',
  });
  const session = new VoiceAgentSession({
    plugins: { realtime: {} },
    endpointingOwner: 'timer',
  });
  session.registerPlugin('realtime', new RealtimeBridge(front));
  return session;
}
```

To let the realtime model hand hard questions to a slower reasoner, follow [the talking–thinking model](/guides/talking-thinking/).

## Build a half-cascade

Ask the realtime model for text only, set `textOnly: true` on the bridge, and register a TTS plugin.

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';
import { RealtimeBridge, fromOpenAIRealtime } from '@kuralle-syrinx/realtime';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

export function createHalfCascade(): VoiceAgentSession {
  const front = fromOpenAIRealtime({
    apiKey: process.env.OPENAI_API_KEY ?? '',
    socketFactory: createNodeWsSocket,
    modalities: ['text'],
  });
  const session = new VoiceAgentSession({
    plugins: { realtime: {}, tts: { api_key: process.env.CARTESIA_API_KEY } },
    endpointingOwner: 'timer',
  });
  session.registerPlugin('realtime', new RealtimeBridge(front, undefined, undefined, { textOnly: true }));
  session.registerPlugin('tts', new CartesiaTTSPlugin());
  return session;
}
```

## Serve the agent

On Node.js, pass your factory to a transport from `@kuralle-syrinx/server-websocket`. Set `authorize` before you accept public traffic.

```ts
import { createVoiceWebSocketServer, installGracefulShutdown } from '@kuralle-syrinx/server-websocket';
import { createAgent } from './agent.js';

const server = await createVoiceWebSocketServer({
  port: 4173,
  path: '/ws',
  createSession: () => createAgent(),
  authorize: (request) => request.headers.origin === 'https://app.example.com',
  maxConcurrentSessions: 100,
});

installGracefulShutdown(server, { drainDeadlineMs: 10 * 60_000 });
```

On `SIGTERM`, the server refuses new connections with close code 1013 and lets the live calls go on, with new turns. It closes when the last caller has left. Calls that remain at `drainDeadlineMs` (10 seconds by default) end with code 1001. Give your platform at least as long before it stops the process.

An `Origin` check stops other websites. It does not identify a user, so check a session cookie or a signed token as well.

| Target | Page |
|---|---|
| Phone calls | [Telephony](/telephony/overview/) |
| Cloudflare Workers | [Deploy on Cloudflare](/guides/deploy-on-cloudflare/) |
| WebRTC | [WebRTC transport](/guides/webrtc-transport/) |
| Your own web page | [Browser client](/reference/browser-client/) |

## Related pages

- [How Syrinx works](/concepts/overview/)
- [Failover and resilience](/guides/failover-and-resilience/)
- [Testing an agent](/reference/testing/)
