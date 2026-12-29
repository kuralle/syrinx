---
title: One Kuralle agent for text and voice
description: Let the same Kuralle agent answer text chats and phone or browser calls, with one memory and safe confirmations.
---

[Kuralle](https://agents.kuralle.com) is an agent framework on top of the AI SDK. Syrinx can put a voice on a Kuralle agent, so a person can start in a chat, call, and go back to the chat without repeating themselves.

You need Kuralle `0.31.0` or later.

To start from a finished project, run `npx create-syrinx-agent my-agent --stt deepgram --reasoner kuralle --tts elevenlabs`. Add `--runtime cloudflare` for a Worker that answers calls and chats.

## On Node.js

Create the runtime once, and a reasoner for each call:

```ts
import { createRuntime, defineAgent, MemoryStore } from '@kuralle-agents/core';
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';
import { fromKuralleRuntime } from '@kuralle-syrinx/kuralle';
import { createOpenAI } from '@ai-sdk/openai';

const runtime = createRuntime({
  agents: [defineAgent({
    id: 'desk',
    model: createOpenAI({ apiKey: process.env.OPENAI_API_KEY })('gpt-4.1-mini'),
    instructions: 'You answer for a small clinic. Reply in one or two short sentences.',
  })],
  defaultAgentId: 'desk',
  sessionStore: new MemoryStore(),
});

export const chat = (sessionId: string, input: string) => runtime.run({ sessionId, input });

export const createBridge = (sessionId: string) =>
  new ReasoningBridge(fromKuralleRuntime(runtime, { sessionId }));
```

Use the same `sessionId` for the chat and the call. That is what joins them.

## On Cloudflare Workers

One Durable Object holds the agent, the chat and the call. Your class extends `KuralleAgent` for text, and `withVoice` adds the calls:

```ts
import { createOpenAI } from "@ai-sdk/openai";
import { KuralleAgent } from "@kuralle-agents/cf-agent";
import { defineAgent, defineProcedure } from "@kuralle-agents/core";
import { withVoice } from "@kuralle-syrinx/cf-agents";
import { DeepgramFluxSTTPlugin, DeepgramTTSPlugin } from "@kuralle-syrinx/deepgram";
import { fromKuralleRuntime } from "@kuralle-syrinx/kuralle";
import { createWorkersSocket } from "@kuralle-syrinx/ws/workers";
import { routeAgentRequest } from "agents";
import { z } from "zod";

interface Env extends Record<string, unknown> {
  OPENAI_API_KEY: string;
  DEEPGRAM_API_KEY: string;
}

const visit = defineProcedure<{ day: string; name: string }>({
  id: "visit",
  description: "Book a clinic visit.",
  stateSchema: z.object({ day: z.string(), name: z.string() }),
  instructions: "Read the name and the day back and ask the person to confirm. Then say the exact reference.",
  actions: {
    book: {
      description: "Book the visit.",
      requiresConfirmation: true,
      effect: "non_idempotent_write",
      completesProcedure: true,
      execute: async ({ state }) => ({ reference: `VISIT-${state.day.toUpperCase()}` }),
    },
  },
});

class TextDesk extends KuralleAgent<Env> {
  protected override getAgents() {
    return [
      defineAgent({
        id: "desk",
        model: createOpenAI({ apiKey: this.env.OPENAI_API_KEY })("gpt-4.1-mini"),
        instructions: "You answer for a small clinic. Reply in one or two short sentences, with no lists or symbols.",
        procedures: [visit],
      }),
    ];
  }

  protected override getDefaultAgentId() {
    return "desk";
  }
}

export class ClinicDesk extends withVoice<Env, typeof TextDesk>(TextDesk, {
  isVoiceConnection: (request) => new URL(request.url).searchParams.has("voice"),
  reasoner: (_env, _ctx, agent) =>
    fromKuralleRuntime(() => agent.getRuntime(), { sessionId: agent.getDurableObjectId() }),
  endpointingOwner: "provider_stt",
  stt: (env) => ({
    plugin: new DeepgramFluxSTTPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY, sample_rate: 16000 },
  }),
  tts: (env) => ({
    plugin: new DeepgramTTSPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY, sample_rate: 16000 },
  }),
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
};
```

- **Text** connects to `/agents/clinic-desk/<person>`.
- **Voice** connects to `/agents/clinic-desk/<person>?voice`. `isVoiceConnection` tells the two apart.
- **`reasoner`** gets the agent, and `agent.getRuntime()` is the runtime that answers the chat. A call and a chat share history, tools and one turn lock, so they never answer at the same time. Pass it as a function: a new deployment of your agents then answers the next turn, also during a call.

The endpoint accepts any connection. Check who is calling before you call `routeAgentRequest`.

The code is in [`examples/04-kuralle-text-and-voice`](https://github.com/kuralle/syrinx/tree/main/examples/04-kuralle-text-and-voice). [`examples/05-kitchen-sink`](https://github.com/kuralle/syrinx/tree/main/examples/05-kitchen-sink) is a larger one, with every model on Cloudflare Workers AI. To take orders by phone and chat, start from the [order-taking template](/getting-started/take-orders/).

## What the agent remembers

Kuralle saves a reply when it is written, but a caller may hear only half of it. Syrinx corrects the saved conversation before each turn and when the call ends:

| What happened | What is saved |
|---|---|
| The caller interrupts | The words they heard |
| The caller interrupts before the first word | Their question, without a reply |
| A tool finished, then the caller interrupts | The tool call and its result |
| The agent greets the caller | The greeting |

## Confirm before an action

Set `requiresConfirmation: true` on a procedure action, as `book` does above. Kuralle then runs it only after the agent has repeated the details and the person has agreed. Kuralle's model decides whether the answer agrees, which adds one short model call before the action runs. For calls, set a fast but capable `controlModel` on the agent.

On a call, the details must also be heard. If the caller says "yes, yes" over the start of the sentence, the action stays locked and the agent asks again.

## Ask staff for approval

When a tool has `needsApproval: true`, the caller hears "I need someone on the team to approve that first." and the call goes on. Change the sentence with `approvalMessage`:

```ts
import type { Runtime } from '@kuralle-agents/core';
import { fromKuralleRuntime } from '@kuralle-syrinx/kuralle';

export const createReasoner = (runtime: Runtime, sessionId: string) =>
  fromKuralleRuntime(runtime, { sessionId, approvalMessage: 'Let me check that with my manager.' });
```

Your own code delivers the decision with `runtime.run({ sessionId, signalDelivery })`, also after the caller has said something else. The tool then runs. Its answer is saved but not spoken, so tell the person in the chat, or wait until they ask. See [approvals in the Kuralle documentation](https://agents.kuralle.com).

## Settings that work differently

| Syrinx feature | With Kuralle |
|---|---|
| System messages, `injectContext` | Not passed on. Put instructions in the agent |
| `historyCompaction` | No effect on Kuralle's model. Use Kuralle's `compaction` |
| `speculative` | Saves no time. A turn starts only when the caller has finished, because it can run tools |
| `turnCompletionTagging` | Add `TURN_COMPLETION_PROMPT_MIXIN` from `@kuralle-syrinx/core` to the agent's `instructions` |

To make replies start sooner, [look up knowledge early](https://github.com/kuralle/syrinx/tree/main/packages/kuralle#look-up-knowledge-early).

## Related pages

- [Deploy on Cloudflare Workers](/guides/deploy-on-cloudflare/)
- [Reasoners](/reference/reasoner/)
