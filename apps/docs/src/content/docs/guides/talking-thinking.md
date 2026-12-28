---
title: The talking–thinking model
description: Pair a fast voice with a slower, grounded reasoner, in a realtime pipeline with RealtimeBridge or in a cascade with createTalkerThinkerReasoner and BackgroundThinker.
---

A fast model replies quickly but reasons shallowly. A reasoner with tools and retrieval is accurate but slow. The talking–thinking model uses both:

- The **talker** is the fast voice. It handles small talk and says what it is checking.
- The **thinker** is a Syrinx `Reasoner`. It answers questions that need facts.

You can build this pair on a realtime speech-to-speech model or on a cascade of separate speech-to-text, language and voice models.

## Choose an approach

| | Realtime | Cascade, same turn | Cascade, later turn |
|---|---|---|---|
| Use | `RealtimeBridge` | `createTalkerThinkerReasoner` | `BackgroundThinker` |
| Package | `@kuralle-syrinx/realtime` | `@kuralle-syrinx/core` | `@kuralle-syrinx/core` |
| Talker | A speech-to-speech model | Any fast `Reasoner` | Your main `Reasoner` |
| Who decides to think | The model calls a delegate tool | The talker starts its reply with `THINK:` | Your code calls `submit` |
| When the answer is spoken | When the talker relays it | In the same reply, after a short lead-in | When the call is quiet, or at once with `INTERRUPT` |
| Can the caller keep talking meanwhile | With Gemini Live `NON_BLOCKING` | No. Speaking stops both models | Yes |
| Who writes the spoken answer | The talker, asked to repeat it word for word | The thinker | The thinker |
| Works with `withVoice` | Yes | Yes | No. Build the session yourself |
| Choose it when | Tone and natural overlap matter most | Answers take a few seconds | Answers take ten seconds or more |

## Realtime: delegate with a tool

`RealtimeBridge`, from `@kuralle-syrinx/realtime`, connects the two through one delegate tool.

```text
caller ⇄ talker ── consult_knowledge(query) ──▶ thinker
            ▲                                      │
            └────────────── answer ◀───────────────┘
```

### Wire the talker and the thinker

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

### Control when the talker consults

The talker decides from its instructions. Name the tool and say which questions need it. The talker then answers simple turns at once, and only factual turns wait for the thinker.

### Control how the answer is spoken

By default the bridge wraps the answer as JSON with `response_text` and `require_repeat_verbatim: true`. This tells the talker to repeat the facts instead of rewording them.

| Option | Values | Effect |
|---|---|---|
| `toolResultFormat` | `'envelope'` (default), `'string'` | Sends the wrapped answer or plain text |
| `renderDirective` | Any string | Adds a `render` instruction, such as `translate_faithfully` |

Pass options as the fourth argument of `RealtimeBridge`.

### Keep the talker speaking during a consult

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

### Show a thinking indicator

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

### Say something while a tool is slow

A caller who hears nothing thinks the call dropped. Set `waitingLines` on a cascade session to fill the silence:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';

export const session = new VoiceAgentSession({
  plugins: { stt: {}, bridge: {}, tts: {} },
  waitingLines: {
    afterMs: 3000,
    everyMs: 8000,
    say: ({ toolName, saidBefore }) => {
      if (saidBefore > 1) return undefined;
      if (toolName === 'find_order') return saidBefore ? 'Still looking for it.' : 'I am looking for your order.';
      return 'One moment, please.';
    },
  },
});
```

| Field | Meaning |
|---|---|
| `afterMs` | Silence before the first line |
| `everyMs` | Silence before each later line. The default is `afterMs` |
| `say` | Returns the line, or `undefined` to stay silent. It receives `toolName`, `waitedMs` and `saidBefore` |

The time counts only real silence. It starts again after the agent or the caller speaks. The lines stop when the tool returns or the caller interrupts. On Cloudflare Workers, pass `waitingLines` to `withVoice`.

The line needs a voice that speaks a sentence as soon as it gets one:

| Voice | A waiting line is heard |
|---|---|
| Deepgram, ElevenLabs, OpenAI-compatible | At once |
| Cartesia | Up to 3 seconds later, because Cartesia waits for more text |
| Grok, Gemini | Not before the reply is complete. Do not use `waitingLines` with these |

### Handle other tools yourself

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

### Run the realtime version on Cloudflare Workers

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

## Cascade: answer in the same turn

`createTalkerThinkerReasoner` joins two reasoners into one. The talker starts each reply with a routing label:

- `DIRECT:` the talker answers alone, and the thinker never runs.
- `THINK:` the talker speaks a short lead-in while the thinker works. The thinker's answer follows in the same reply.

```text
caller ─▶ STT ─▶ talker ─ DIRECT: ─▶ full answer ──────────────▶ TTS
                   │
                   └───── THINK: ──▶ "Let me check your order." ─▶ TTS
                            └─────▶ thinker ─▶ grounded answer ──▶ TTS
```

Syrinx removes the label, so the caller never hears it. The thinker starts as soon as `THINK:` is read. It does not wait for the lead-in to finish.

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/aisdk ai @ai-sdk/openai
```

```ts
import {
  TALKER_THINKER_PROMPT_MIXIN,
  createTalkerThinkerReasoner,
  type Reasoner,
  type VoiceAgentSession,
} from '@kuralle-syrinx/core';
import { ReasoningBridge, fromStreamText } from '@kuralle-syrinx/aisdk';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

export function addTalkerAndThinker(session: VoiceAgentSession, thinker: Reasoner): void {
  const talker = fromStreamText({
    model: openai('gpt-6-luna'),
    system: `You are a warm, concise phone assistant for a shop.\n\n${TALKER_THINKER_PROMPT_MIXIN}`,
    providerOptions: { openai: { reasoningEffort: 'none' } },
  });

  session.registerPlugin('bridge', new ReasoningBridge(
    createTalkerThinkerReasoner({ talker, thinker, bus: session.bus }),
  ));
}
```

`TALKER_THINKER_PROMPT_MIXIN` teaches the model the two labels. Always add it, or its rules in your own words, to the talker's prompt.

| Option | Default | Meaning |
|---|---|---|
| `talker` | Required | The fast reasoner |
| `thinker` | Required | The grounded reasoner |
| `directPrefix` | `DIRECT:` | Label for a complete answer |
| `thinkPrefix` | `THINK:` | Label for a lead-in |
| `bus` | None | Where to report the `talker_thinker.route` metric |
| `contextId` | Empty | Context ID for that metric |

The prompt mixin names the default labels. If you change a label, write the matching prompt yourself.

### What happens when something goes wrong

| Event | Result |
|---|---|
| The caller interrupts | Both models stop through the same abort signal |
| The talker forgets its label | Its text is dropped, and the thinker answers |
| The talker fails before its answer starts | The thinker answers |
| The thinker fails | The turn reports an error, like any other reasoner |
| A suspended run resumes | The turn goes straight to the thinker |

Keep the lead-in to one short sentence. The answer cannot start until the lead-in has been spoken. The [benchmark post](/blog/sub-second-cascaded-voice-on-cloudflare-workers/#pattern-1-results) shows what this costs.

### Use it with `withVoice`

Return the joined reasoner from the `reasoner` option:

```ts
import { createTalkerThinkerReasoner, type Reasoner } from '@kuralle-syrinx/core';

export const reasonerFor = (talker: Reasoner, thinker: Reasoner) => () =>
  createTalkerThinkerReasoner({ talker, thinker });
```

`withVoice` does not expose the bus, so the route metric is not available there.

## Cascade: think across turns

`BackgroundThinker` runs a reasoner beside the conversation. The talker ends its turn and keeps chatting. The answer is spoken later, as a new assistant message. It joins the history, so the talker knows what was said.

This example lets the talker start the work with a tool:

```ts
import { BackgroundThinker, type Reasoner, type VoiceAgentSession } from '@kuralle-syrinx/core';
import { ReasoningBridge, fromStreamText } from '@kuralle-syrinx/aisdk';
import { isStepCount, tool, type LanguageModel } from 'ai';
import { z } from 'zod';

export function addBackgroundThinker(
  session: VoiceAgentSession,
  talkerModel: LanguageModel,
  thinker: Reasoner,
): void {
  const background = new BackgroundThinker({ thinker, scheduling: 'WHEN_IDLE' });
  let contextId = 'call';

  const research = tool({
    description: 'Start slow research. The answer is spoken to the caller later.',
    inputSchema: z.object({ question: z.string().describe('A self-contained question') }),
    execute: async ({ question }) => {
      background.submit({ contextId, userText: question, messages: [] });
      return 'Started. Tell the caller you will come back with the answer.';
    },
  });

  session.registerPlugin('bridge', new ReasoningBridge(fromStreamText({
    model: talkerModel,
    system: 'You are a phone assistant. Use research for any question that needs facts.',
    tools: { research },
    stopWhen: isStepCount(2),
  })));

  session.registerPlugin('background', {
    initialize: async (bus) => {
      background.attach(bus);
      bus.on('user.input', (turn) => { contextId = turn.contextId; });
    },
    close: async () => background.dispose(),
  });
}
```

Call it before `session.start()`. The `background` plugin attaches the thinker when the session starts and disposes of it when the session closes.

:::caution
Do not combine this example with `speculative: true`. A speculative draft can call the tool and then be thrown away, but the research would still run.
:::

### Choose when the answer is spoken

| `scheduling` | Behaviour |
|---|---|
| `WHEN_IDLE` (default) | Waits until the caller has stopped talking and no reply is being generated or played |
| `INTERRUPT` | Stops the current reply and speaks at once. Use it for urgent results only |

Set it for every task in the constructor, or for one task in `submit`. Finished answers are spoken one at a time.

### Control running tasks

| Member | What it does |
|---|---|
| `attach(bus)` | Connects to a session. Call it once, before `submit` |
| `submit({ contextId, userText, messages })` | Starts a task and returns its `taskId`. You can pass your own `taskId` |
| `cancel(taskId)` | Stops one task. Returns `false` if it is not running |
| `cancelAll()` | Stops every task and drops answers that are waiting |
| `dispose()` | Cancels everything and detaches from the bus |

| Option | Default | Meaning |
|---|---|---|
| `thinker` | Required | The reasoner that does the work |
| `scheduling` | `WHEN_IDLE` | When to speak |
| `cancelOnBargeIn` | `false` | Cancel all tasks when the caller interrupts |
| `onResult` | None | Called with the text, tool calls, tool results, stage timings and usage of each delivered answer |

An interruption does not cancel tasks by default, because the caller may only be chatting. A failed task speaks nothing. It reports a recoverable `llm.error`, and the call continues.

## Related pages

- [Realtime providers](/providers/realtime/)
- [Reasoner reference](/reference/reasoner/)
- [Observability](/reference/observability/)
- [Deploy on Cloudflare](/guides/deploy-on-cloudflare/)
