---
title: Reasoners
description: The Reasoner interface in Syrinx 6.0.0, its stream parts, the ReasoningBridge options and the ready-made adapters.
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
- **Stop when `turn.signal` aborts.** This happens when the caller interrupts. Pass the signal to `fetch` and to your model.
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
| `toolArgs` | `object`, optional | Arguments from a realtime model that delegated |
| `resume` | `{ runId, data }`, optional | Continues a suspended run |

A `ReasonerMessage` has a `role` (`system`, `user`, `assistant` or `tool`), a `content` string and an optional `toolCallId`.

## Stream parts

| `type` | Fields | Effect |
|---|---|---|
| `text-delta` | `text` | Spoken to the caller |
| `tool-call` | `toolId`, `toolName`, `args` | Reported as `agent_tool_call` |
| `tool-result` | `toolId`, `toolName`, `result` | Reported as `agent_tool_result` |
| `client-message` | `payload` | Sent to the client, not spoken |
| `control` | `name`, `payload` | Framework signal, not spoken |
| `blocked` | `userFacingMessage`, `payload?` | A guardrail stopped the reply. The message is spoken |
| `suspended` | `runId`, `prompt?`, `payload` | The run waits for input |
| `error` | `cause`, `recoverable` | The turn failed |
| `finish` | `reason`, `text`, `usage?` | The turn ended |

`finish.reason` is `stop`, `tool` or `length`. Include `usage` so that [cost tracking](/reference/usage-and-pricing/) works.

## Ready-made adapters

| Function | Package | Wraps |
|---|---|---|
| `fromStreamText(config)` | `@kuralle-syrinx/aisdk` | An AI SDK `streamText` configuration |
| `fromAiSdkAgent(agent)` | `@kuralle-syrinx/aisdk` | An AI SDK agent |
| `fromStreamFactory(factory)` | `@kuralle-syrinx/aisdk` | A function that returns an AI SDK stream |
| `fromKuralleRuntime(runtime, options)` | `@kuralle-syrinx/kuralle` | A Kuralle runtime |
| `fromMastraAgent(agent)` | `@kuralle-syrinx/mastra` | A Mastra agent |

In TypeScript, cast a Mastra agent with `agent as unknown as MastraAgentLike`. The adapter exports that type.

Kuralle stores its own conversation history. The others receive history from `ReasoningBridge`.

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
| `max_history_turns` | `12` | Turns of history sent to the reasoner |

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

Compaction starts above `highWaterTokens` and keeps the newest `retainMessages` messages.

## Combine reasoners

| Class | What it does |
|---|---|
| `HedgedReasoner` | Starts a backup when the primary is slow, and keeps the first to answer |
| `RoutingReasoner` | Sends each turn to the reasoner that your `classify` function picks |

Both come from `@kuralle-syrinx/core` and are reasoners themselves, so you can nest them.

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

## Pause for input

A `suspended` part ends the turn and saves `runId`. The caller hears `prompt`. When the caller answers, the bridge calls `stream` again with `resume`. Give the bridge a `runStore` so that the pause survives a restart.

## Related pages

- [Build a voice agent](/guides/building-a-voice-agent/)
- [Failover and resilience](/guides/failover-and-resilience/)
- [Packets](/reference/packets/)
