# @kuralle-syrinx/kuralle

Runs a [Kuralle](https://github.com/kuralle) agent runtime inside a [Syrinx](https://github.com/kuralle/syrinx) voice agent. It works on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/kuralle @kuralle-syrinx/aisdk @kuralle-syrinx/core \
  @kuralle-agents/core @ai-sdk/openai
```

`@kuralle-agents/core` is a peer dependency. Use version `0.13.0` or later, below `1.0.0`.

## Use

```ts
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';
import { fromKuralleRuntime } from '@kuralle-syrinx/kuralle';
import { createRuntime, defineAgent, MemoryStore } from '@kuralle-agents/core';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

const runtime = createRuntime({
  agents: [defineAgent({
    id: 'support',
    model: openai('gpt-4.1-mini'),
    instructions: 'You are a helpful voice assistant. Keep replies short.',
  })],
  defaultAgentId: 'support',
  sessionStore: new MemoryStore(),
});

export const createBridge = (sessionId: string): ReasoningBridge =>
  new ReasoningBridge(fromKuralleRuntime(runtime, { sessionId }));
```

Create the runtime once per process. Create a bridge for each conversation and register it in the `bridge` slot.

## Options

| Option | Meaning |
|---|---|
| `sessionId` | Required. The Kuralle session that holds the history |
| `userId` | Optional user ID |
| `agentId` | Optional agent to run instead of the default |
| `prepare` | Optional. Starts read-only work while the caller is still speaking |

## Look up knowledge early

With `knowledge: { autoRetrieve: true }`, Kuralle searches your knowledge base before each reply. `earlyKnowledge` starts that search while the caller is still speaking:

```ts
const { knowledge, prepare } = earlyKnowledge({ embedder, retriever });
const runtime = createRuntime({ agents, defaultAgentId, sessionStore, knowledge });

export const createReasoner = (sessionId: string) =>
  fromKuralleRuntime(runtime, { sessionId, prepare });
```

`topK` defaults to `5`. Expect about three or four searches per turn instead of one, because the transcript changes as the caller speaks. Searches with an agent-level `filter` or a different `topK` are not started early.

## How history works

Kuralle stores the conversation. The adapter sends only the caller's latest words. When the caller interrupts, the adapter corrects the stored reply so that it holds only the words the caller heard.

## Other exports

`runKuralleTurn`, `awaitKuralleTurn` and `buildKuralleTurnRunOptions` run a single turn outside a voice session. `reconcileSpokenPrefix` and `rewriteLastAssistant` correct stored replies.

## Documentation

- [Reasoners](https://syrinx.asyncdot.com/reference/reasoner/)
- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/kuralle)

## License

MIT
