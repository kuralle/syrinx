---
title: The talking–thinking model
description: Pair a fast realtime voice model with a slower, grounded reasoner by using RealtimeBridge and one delegate tool.
---

A realtime speech-to-speech model replies quickly but reasons shallowly. A reasoner with tools and retrieval is accurate but slow. The talking–thinking model uses both:

- The **talker** is a realtime model. It hears, speaks and handles small talk.
- The **thinker** is a Syrinx `Reasoner`. It answers questions that need facts.
- **`RealtimeBridge`**, from `@kuralle-syrinx/realtime`, connects them through one delegate tool.

```text
caller ⇄ talker ── consult_knowledge(query) ──▶ thinker
            ▲                                      │
            └────────────── answer ◀───────────────┘
```

## Wire the talker and the thinker

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/realtime @kuralle-syrinx/aisdk \
  @kuralle-syrinx/ws ai @ai-sdk/openai
```

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { RealtimeBridge, fromOpenAIRealtime, type RealtimeToolDef } from '@kuralle-syrinx/realtime';
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

const CONSULT_TOOL: RealtimeToolDef = {
  name: 'consult_knowledge',
  description: 'Look up facts. Use it for real questions, not for greetings or small talk.',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string', description: 'A self-contained question.' } },
    required: ['query'],
  },
};

export function createAgent(): VoiceAgentSession {
  const thinker = fromStreamText({
    model: openai('gpt-4.1-mini'),
    system: 'Answer with facts. Be concise.',
  });

  const talker = fromOpenAIRealtime({
    apiKey: process.env.OPENAI_API_KEY ?? '',
    socketFactory: createNodeWsSocket,
    instructions: [
      'You are a warm, concise phone assistant.',
      'Answer greetings and small talk yourself.',
      'For any question about facts, call consult_knowledge and speak its answer.',
      'Never invent facts.',
    ].join('\n'),
    tools: [CONSULT_TOOL],
  });

  const session = new VoiceAgentSession({
    plugins: { realtime: {} },
    endpointingOwner: 'timer',
  });
  session.registerPlugin('realtime', new RealtimeBridge(talker, thinker, CONSULT_TOOL.name));
  return session;
}
```

The third argument of `RealtimeBridge` is the delegate tool name. Calls to that tool go to the thinker. It defaults to `consult_knowledge`.

## Control when the talker consults

The talker decides from its instructions. Name the tool and say which questions need it. The talker then answers simple turns at once, and only factual turns wait for the thinker.

## Control how the answer is spoken

By default the bridge wraps the answer as JSON with `response_text` and `require_repeat_verbatim: true`. This tells the talker to repeat the facts instead of rewording them.

| Option | Values | Effect |
|---|---|---|
| `toolResultFormat` | `'envelope'` (default), `'string'` | Sends the wrapped answer or plain text |
| `renderDirective` | Any string | Adds a `render` instruction, such as `translate_faithfully` |

Pass options as the fourth argument of `RealtimeBridge`.

## Keep the talker speaking during a consult

Gemini Live can continue its turn while a tool runs. Set `delegateBehavior` to use this:

```ts
import { RealtimeBridge, type RealtimeAdapter } from '@kuralle-syrinx/realtime';
import type { Reasoner } from '@kuralle-syrinx/core';

export const createBridge = (talker: RealtimeAdapter, thinker: Reasoner) =>
  new RealtimeBridge(talker, thinker, 'consult_knowledge', {
    delegateBehavior: 'NON_BLOCKING',
    delegateAnswerScheduling: 'INTERRUPT',
  });
```

Also declare the tool with `behavior: 'NON_BLOCKING'` in the adapter's `tools`. The option has an effect only when the adapter reports `caps.supportsToolBehavior`. Of the adapters Syrinx ships, only Gemini Live does.

## Show a thinking indicator

The session emits `tool_call_cue` while a delegate call runs:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function watchConsults(session: VoiceAgentSession, setThinking: (on: boolean) => void): void {
  session.on('tool_call_cue', ({ phase }) => {
    if (phase === 'delayed') setThinking(true);
    if (phase === 'complete' || phase === 'failed') setThinking(false);
  });
}
```

`delayed` fires only when the call is still running after `delayCueAfterMs`, which defaults to 2000. Set it on `VoiceAgentSession`; `0` turns it off. Browser clients receive the same phases as `tool_call_started`, `tool_call_delayed`, `tool_call_complete` and `tool_call_failed` messages.

## Handle other tools yourself

Give the bridge an `onFrontToolCall` function for tools that should not reach the thinker, such as ending the call. Return the text to give back to the talker. If you return `undefined`, the talker receives an empty result.

```ts
import { RealtimeBridge, type RealtimeAdapter } from '@kuralle-syrinx/realtime';
import type { Reasoner } from '@kuralle-syrinx/core';

export const createBridge = (talker: RealtimeAdapter, thinker: Reasoner, hangUp: () => void) =>
  new RealtimeBridge(talker, thinker, 'consult_knowledge', {
    onFrontToolCall: ({ toolName }) => {
      if (toolName !== 'end_call') return `Unknown tool: ${toolName}`;
      hangUp();
      return 'Call ended.';
    },
  });
```

## Run it on Cloudflare Workers

`withVoice` from `@kuralle-syrinx/cf-agents` builds the bridge for you:

```ts
import { Agent } from 'agents';
import { withVoice } from '@kuralle-syrinx/cf-agents';
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { fromOpenAIRealtime, type RealtimeToolDef } from '@kuralle-syrinx/realtime';
import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';
import { createOpenAI } from '@ai-sdk/openai';

interface Env extends Record<string, unknown> {
  OPENAI_API_KEY: string;
}

const CONSULT_TOOL: RealtimeToolDef = {
  name: 'consult_knowledge',
  description: 'Look up facts.',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
};

export class VoiceSession extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  realtime: (env, ctx) => fromOpenAIRealtime({
    apiKey: env.OPENAI_API_KEY,
    socketFactory: createWorkersSocket,
    tools: [CONSULT_TOOL],
    resumeHistory: () => ctx.resume?.history() ?? [],
  }),
  delegateToolName: CONSULT_TOOL.name,
  reasoner: (env) => fromStreamText({
    model: createOpenAI({ apiKey: env.OPENAI_API_KEY })('gpt-4.1-mini'),
    system: 'Answer with facts. Be concise.',
  }),
  onDelegateResult: ({ query, durationMs, grounded }) => {
    console.log(JSON.stringify({ query, durationMs, grounded }));
  },
}) {}
```

`grounded` is `true` when the thinker used a tool result to answer.

## Related pages

- [Realtime providers](/providers/realtime/)
- [Reasoner reference](/reference/reasoner/)
- [Deploy on Cloudflare](/guides/deploy-on-cloudflare/)
