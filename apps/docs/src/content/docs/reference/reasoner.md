---
title: Reasoners
description: The Reasoner interface in Syrinx, its stream parts, the ReasoningBridge options and the ready-made adapters.
---

A `Reasoner` turns the user's words into a streamed reply. It is the only contract between Syrinx and your LLM or agent framework. The types come from `@kuralle-syrinx/core`.

## Write a reasoner

Implement `stream`. It returns an async iterable of parts.

```ts
import type { Reasoner } from '@kuralle-syrinx/core';

export const echo: Reasoner = {
  async *stream(turn) {
    const text = `You said: ${turn.userText}`;
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: 'stop', text };
  },
};
```

Follow these rules:

- **Yield each part as soon as you have it.** Buffered text delays the first sound the caller hears.
- **Stop when `turn.signal` aborts.** This happens when the caller interrupts. Pass the signal to `fetch` and to your model. If you run tools that change something, see [Let started tools finish](#let-started-tools-finish).
- **End with one `finish` part.**

## Register it

`ReasoningBridge` from `@kuralle-syrinx/aisdk` runs any reasoner in the `bridge` slot.

```ts
import type { Reasoner, VoiceAgentSession } from '@kuralle-syrinx/core';
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';

export function useReasoner(session: VoiceAgentSession, reasoner: Reasoner): void {
  session.registerPlugin('bridge', new ReasoningBridge(reasoner));
}
```

## `ReasonerTurn`

| Field | Type | Meaning |
|---|---|---|
| `userText` | `string` | What the user said |
| `messages` | `ReasonerMessage[]` | Earlier messages |
| `signal` | `AbortSignal` | Aborts on interruption |
| `turnId` | `string`, optional | The caller's turn. It stays the same if the reply is started again |
| `confirmed` | `Promise<void>`, optional | Set on an early draft. Resolves when the caller has really finished |
| `toolArgs` | `object`, optional | Arguments from a realtime model that delegated |
| `resume` | `{ runId, data }`, optional | Continues a suspended run |

A `ReasonerMessage` has a `role` (`system`, `user`, `assistant` or `tool`), a `content` string and an optional `toolCallId`. An `assistant` message with a `toolCallId` is a tool call, with `toolName` and `toolArgs`. The `tool` message with the same `toolCallId` holds the result. You get both when the caller did not hear the whole reply that followed the tool. Messages from this call also have a `turnId`. An assistant message has `cutShort: true` when the caller did not hear all of it, and its `content` then holds only what they heard.

## Stream parts

| `type` | Fields | Effect |
|---|---|---|
| `text-delta` | `text` | Spoken to the caller |
| `tool-call` | `toolId`, `toolName`, `args` | Reported as `agent_tool_call` |
| `tool-result` | `toolId`, `toolName`, `result` | Reported as `agent_tool_result` |
| `client-message` | `payload` | Sent to the client, not spoken |
| `stage-timing` | `stage`, `durationMs` | Reported as the `reasoner.<stage>_ms` metric, not spoken |
| `control` | `name`, `payload` | Framework signal, not spoken |
| `blocked` | `userFacingMessage`, `payload?` | A guardrail stopped the reply. The message is spoken |
| `suspended` | `runId`, `prompt?`, `payload` | The run waits for input |
| `error` | `cause`, `recoverable` | The turn failed |
| `finish` | `reason`, `text`, `usage?` | The turn ended |

`finish.reason` is `stop`, `tool` or `length`. Include `usage` so that [cost tracking](/reference/usage-and-pricing/) works.

### Report where the time goes

Yield a `stage-timing` part after slow work that comes before the first token. `stage` is `retrieval`, `routing` or `tool`.

```ts
import type { Reasoner } from '@kuralle-syrinx/core';

export const withRetrieval = (
  search: (query: string) => Promise<string>,
  answer: (facts: string) => Reasoner,
): Reasoner => ({
  async *stream(turn) {
    const startedAt = Date.now();
    const facts = await search(turn.userText);
    yield { type: 'stage-timing', stage: 'retrieval', durationMs: Date.now() - startedAt };
    yield* answer(facts).stream(turn);
  },
});
```

Retrieval time also reaches the browser as `retrievalMs`. See [Observability](/reference/observability/#split-llm-time).

### Let started tools finish

An interruption aborts `turn.signal`. If that also stops a payment halfway, nobody knows whether it went through. Wrap your stream in `finishStartedTools`: it passes the interruption on only when no tool is running.

```ts
import { finishStartedTools, type Reasoner } from '@kuralle-syrinx/core';

export const withSafeTools = (reasoner: Reasoner): Reasoner => ({
  stream: (turn) => finishStartedTools(turn, (open) => reasoner.stream(open), { interruptibleTools: ['search'] }),
});
```

Your stream must yield a `tool-call` part before each tool runs and a `tool-result` part after it. `ReasoningBridge` then reads on until the result is there, and gives it to the next turn. The adapters for the AI SDK and Mastra do this for you.

### Look things up before the turn ends

Add `prepare` to start slow, read-only work while the caller is still speaking. `ReasoningBridge` calls it each time the transcript of the turn changes, so expect several calls per turn. Never change data in it, because the caller may not have finished.

For a Kuralle runtime, `earlyKnowledge` does this for you. Pass its `knowledge` to `createRuntime` and its `prepare` to `fromKuralleRuntime`. The [package README](https://github.com/kuralle/syrinx/tree/main/packages/kuralle#look-up-knowledge-early) has the full example.

### Keep your own history

If your framework stores the conversation, two things go wrong after an interruption: it saved words the caller never heard, and a draft may have run a tool. Handle both:

- **Wait for `turn.confirmed`** before you do anything that can't be undone.
- **Correct your copy** from `turn.messages` at the start of each turn.
- **Add `settle(messages)`** for the last turn. `ReasoningBridge` calls it when the call ends, with everything that was said and heard.

`fromKuralleRuntime` does all three.

## Ready-made adapters

| Function | Package | Wraps |
|---|---|---|
| `fromStreamText(config)` | `@kuralle-syrinx/aisdk` | An AI SDK `streamText` configuration |
| `fromAiSdkAgent(agent)` | `@kuralle-syrinx/aisdk` | An AI SDK agent |
| `fromStreamFactory(factory)` | `@kuralle-syrinx/aisdk` | A function that returns an AI SDK stream |
| `fromKuralleRuntime(runtime, options)` | `@kuralle-syrinx/kuralle` | A Kuralle runtime |
| `fromMastraAgent(agent)` | `@kuralle-syrinx/mastra` | A Mastra agent |

Kuralle stores its own conversation history, and the adapter keeps it true to what the caller heard. See [one Kuralle agent for text and voice](/guides/kuralle/). The others receive history from `ReasoningBridge`.

The AI SDK adapters need `ai` version 7. The history can contain messages with the `system` role, which AI SDK 7 rejects by default. `fromStreamText` allows them for you. With the other two adapters, set `allowSystemInMessages: true` yourself:

```ts
import { ToolLoopAgent, streamText, type LanguageModel } from 'ai';
import { fromAiSdkAgent, fromStreamFactory } from '@kuralle-syrinx/aisdk';

export const fromAgent = (model: LanguageModel) =>
  fromAiSdkAgent(new ToolLoopAgent({ model, instructions: 'Be brief.', allowSystemInMessages: true }));

export const fromFactory = (model: LanguageModel) =>
  fromStreamFactory(async function* ({ messages, signal }) {
    yield* streamText({
      model,
      instructions: 'Be brief.',
      messages,
      abortSignal: signal,
      allowSystemInMessages: true,
    }).stream;
  });
```

`fromStreamText` sends the session ID as OpenAI's prompt cache key. OpenAI accepts at most 64 characters, so Syrinx shortens longer IDs. Call `boundPromptCacheKey(key)` from `@kuralle-syrinx/core` to do the same in your own reasoner.

## `ReasoningBridge` options

Pass these as the second constructor argument:

| Option | Default | Meaning |
|---|---|---|
| `speculative` | Off | Start the reply on an early end-of-turn signal |
| `turnCompletionTagging` | Off | Ask the model whether the caller has finished |
| `historyCompaction` | Off | Summarise old messages when history grows |
| `sessionStore` | None | Save history between sessions |
| `sessionId` | None | Key for `sessionStore` |
| `runStore` | None | Remember suspended runs |

Set these in `plugins.bridge`:

| Key | Default | Meaning |
|---|---|---|
| `timeout_ms` | `30000` | Limit for one reply |
| `prewarm_timeout_ms` | `10000` | Limit for warm-up |
| `max_history_turns` | `12` | Turns of history sent to the reasoner. With `historyCompaction`, older turns are summarised instead of left out |

### Speculative replies need an early signal

`speculative: true` works only when a plugin sends `eos.interim`. Of the plugins Syrinx ships, `DeepgramFluxSTTPlugin` and `TurnDetectorPlugin` do. With any other setup, the session prints a warning when it starts and records the metric `speculative.unsupported_stt`.

Keep tools with side effects out of speculative replies. A draft can run a tool and then be discarded.

### Summarise long calls

```ts
import { SummarizingHistoryCompactor, type Reasoner } from '@kuralle-syrinx/core';
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';

export const createBridge = (main: Reasoner, summariser: Reasoner): ReasoningBridge =>
  new ReasoningBridge(main, {
    historyCompaction: {
      compactor: new SummarizingHistoryCompactor(summariser),
      highWaterTokens: 4000,
      retainMessages: 8,
    },
  });
```

The summary is written in the background, so the caller never waits for it. It starts when the history passes `highWaterTokens` or `max_history_turns`. From then on, the reasoner receives the summary and the messages after it, with at least the newest `retainMessages` word for word.

`sessionStore` always keeps the full conversation. If the summary fails, the reasoner keeps receiving every message, and the bridge tries again after a later turn.

## Combine reasoners

| Export | What it does |
|---|---|
| `HedgedReasoner` | Starts a backup when the primary is slow, and keeps the first to answer |
| `RoutingReasoner` | Sends each turn to the reasoner that your `classify` function picks |
| `createTalkerThinkerReasoner` | Lets a fast talker answer or speak a lead-in while a thinker works |

All three come from `@kuralle-syrinx/core` and produce reasoners, so you can nest them. `BackgroundThinker` runs a reasoner beside the call and speaks its answer later. Both are explained in [the talking–thinking model](/guides/talking-thinking/).

```ts
import { RoutingReasoner, type Reasoner } from '@kuralle-syrinx/core';

export const route = (fast: Reasoner, smart: Reasoner): Reasoner =>
  new RoutingReasoner({
    routes: [
      { id: 'fast', reasoner: fast },
      { id: 'smart', reasoner: smart },
    ],
    classify: async (turn) => (turn.userText.length > 120 ? 'smart' : 'fast'),
  });
```

## When a reasoner fails

Every failure ends the turn with an `error` part or a thrown error. Syrinx never drops it:

- The session emits an `error` event with `stage: 'llm.error'`.
- The server prints one line with `console.error`.
- Browser clients receive an `error` message with `component: 'llm.error'`.

The `category` tells you whether a retry can help. A `402` payment error is not recoverable, and a `429` rate limit is. Syrinx does not retry again after the AI SDK has used up its own retries.

## Pause for input

A `suspended` part ends the turn and saves `runId`. The caller hears `prompt`. When the caller answers, the bridge calls `stream` again with `resume`. Give the bridge a `runStore` so that the pause survives a restart.

## Related pages

- [Build a voice agent](/guides/building-a-voice-agent/)
- [The talking–thinking model](/guides/talking-thinking/)
- [Failover and resilience](/guides/failover-and-resilience/)
- [Packets](/reference/packets/)
