# @kuralle-syrinx/kuralle

Runs a [Kuralle](https://github.com/kuralle) agent runtime inside a [Syrinx](https://github.com/kuralle/syrinx) voice agent. It works on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/kuralle @kuralle-syrinx/aisdk @kuralle-syrinx/core \
  @kuralle-agents/core @ai-sdk/openai
```

`@kuralle-agents/core` is a peer dependency. Use version `0.29.0` or later, below `1.0.0`.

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
| `approvalMessage` | Optional. What the caller hears when a tool waits for staff approval: a string, or a function of Kuralle's interrupt. Default: "I need someone on the team to approve that first." |

## Look up knowledge early

With `knowledge: { autoRetrieve: true }`, Kuralle searches your knowledge base before each reply. `earlyKnowledge` starts that search while the caller is still speaking:

```ts
const { knowledge, prepare } = earlyKnowledge({ retriever });
const runtime = createRuntime({ agents, defaultAgentId, sessionStore, knowledge });

export const createReasoner = (sessionId: string) =>
  fromKuralleRuntime(runtime, { sessionId, prepare });
```

`topK` defaults to `5`. Expect about three or four searches per turn instead of one, because the transcript changes as the caller speaks. Searches with an agent-level `filter` or a different `topK` are not started early.

## Keep one conversation across text and voice

Kuralle stores the conversation under `sessionId`. Use the same ID for text chat and calls, and the agent remembers both. The [text and voice guide](https://syrinx.asyncdot.com/guides/kuralle/) has a full Cloudflare example.

The adapter corrects what Kuralle stored, before each turn and when the call ends:

- When the caller interrupts, only the words they heard stay in the reply.
- A tool call that finished stays, with its result, even if the caller never heard the answer.
- Things the agent said on its own, such as a greeting, are added.

## Confirm before an action

When a procedure action has `requiresConfirmation: true`, Kuralle waits until the person has answered a reply that repeats the details. On a call, the adapter also checks that the reply was heard. If the caller cuts it short, an early "yes" does not run the action.

This covers the turn right after the cut. If the agent then says something else in full and the caller says "yes" to that, Kuralle allows the action. Tell the agent in the procedure's `instructions` to repeat the details after an interruption.

## Good to know

- **Instructions:** put them in the Kuralle agent. Syrinx system messages and notes from `injectContext` do not reach Kuralle. With `turnCompletionTagging`, add `TURN_COMPLETION_PROMPT_MIXIN` to the agent's `instructions`.
- **Long calls:** use Kuralle's `compaction` option. The bridge's `historyCompaction` does not change what Kuralle sends to the model.
- **`speculative`:** a Kuralle turn starts only when the caller has finished, because it can run tools. Use `prepare` to save time.
- **Staff approval:** the caller hears `approvalMessage`, and the call goes on. Your own code delivers the decision with `runtime.run({ sessionId, signalDelivery })`.

## Documentation

- [One Kuralle agent for text and voice](https://syrinx.asyncdot.com/guides/kuralle/)
- [Reasoners](https://syrinx.asyncdot.com/reference/reasoner/)
- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/kuralle)

## License

MIT
