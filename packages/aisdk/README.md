# @kuralle-syrinx/aisdk

Runs any reasoner inside a [Syrinx](https://github.com/kuralle/syrinx) voice agent, with adapters for the Vercel AI SDK 7. It works on Node.js 22 and Cloudflare Workers.

`ReasoningBridge` is the plugin for the `bridge` slot. It also runs reasoners that do not use the AI SDK, such as Kuralle and Mastra.

## Install

```bash
npm install @kuralle-syrinx/aisdk @kuralle-syrinx/core ai @ai-sdk/openai
```

## Use

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { ReasoningBridge, fromStreamText } from '@kuralle-syrinx/aisdk';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

export function addReasoner(session: VoiceAgentSession): void {
  session.registerPlugin('bridge', new ReasoningBridge(fromStreamText({
    model: openai('gpt-4.1-mini'),
    system: 'You are a helpful voice assistant. Keep replies short.',
  })));
}
```

### Turn off reasoning for voice

Reasoning tokens arrive before the first spoken word. With `gpt-6-luna` and `@ai-sdk/openai` 4, `reasoningEffort` is the only setting you need:

```ts
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { openai } from '@ai-sdk/openai';

export const reasoner = fromStreamText({
  model: openai('gpt-6-luna'),
  system: 'You are a concise phone assistant.',
  providerOptions: { openai: { reasoningEffort: 'none' } },
});
```

### Do not wait for a slow model

A hosted model sometimes takes many seconds to begin. `hedgeModel` sends the same request again after `afterMs` (1,000 by default), uses the answer that begins first and stops the other:

```ts
import { hedgeModel } from '@kuralle-syrinx/aisdk';

export const model = hedgeModel(gemma, { afterMs: 1_000 });
```

Tools run once, because only the model request is repeated. You pay for the second request when it is sent. It works with streaming calls.

## Exports

| Export | Purpose |
|---|---|
| `ReasoningBridge` | Plugin that runs a `Reasoner` |
| `fromStreamText(config)` | Wraps an AI SDK `streamText` configuration |
| `fromAiSdkAgent(agent)` | Wraps an AI SDK agent |
| `fromStreamFactory(factory)` | Wraps a function that returns an AI SDK stream |
| `hedgeModel(model, { afterMs })` | Asks the model again when it is late, and uses the first answer |
| `RunStore` | Interface that remembers suspended runs |

## Bridge options

Pass these as the second argument of `ReasoningBridge`:

| Option | Default | Meaning |
|---|---|---|
| `speculative` | Off | Start the reply on an early end-of-turn signal. Needs Deepgram Flux or `TurnDetectorPlugin` |
| `turnCompletionTagging` | Off | Ask the model whether the caller has finished |
| `historyCompaction` | Off | Summarise old messages in the background. `sessionStore` keeps the full conversation |
| `sessionStore`, `sessionId` | None | Save history between sessions |
| `runStore` | None | Remember suspended runs |

Set these in `plugins.bridge`:

| Key | Default | Meaning |
|---|---|---|
| `timeout_ms` | `30000` | Limit for one reply |
| `prewarm_timeout_ms` | `10000` | Limit for warm-up |
| `max_history_turns` | `12` | Turns of history sent to the reasoner. With `historyCompaction`, older turns are summarised instead of left out |

## Upgrade from AI SDK 6

Install `ai` version 7 and `@ai-sdk/openai` version 4. `fromStreamText` keeps its `system` option. With `fromAiSdkAgent` and `fromStreamFactory`, set `allowSystemInMessages: true` on your `ToolLoopAgent` or `streamText` call, because the history can contain system messages.

## Tools

If you use tools, set `stopWhen` in `fromStreamText` so that the model can speak after a tool call.

## Documentation

- [Reasoners](https://syrinx.asyncdot.com/reference/reasoner/)
- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/aisdk)

## License

MIT
