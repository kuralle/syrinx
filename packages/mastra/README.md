# @kuralle-syrinx/mastra

Runs a [Mastra](https://mastra.ai) agent inside a [Syrinx](https://github.com/kuralle/syrinx) voice agent.

It works on Node.js 22. On Cloudflare Workers it needs the `nodejs_compat` compatibility flag, because Mastra uses Node.js modules.

## Install

```bash
npm install @kuralle-syrinx/mastra @kuralle-syrinx/aisdk @kuralle-syrinx/core \
  @mastra/core @ai-sdk/openai
```

`@mastra/core` is a peer dependency. Use version `1.41.0` or later, below `2.0.0`.

## Use

```ts
import { Agent } from '@mastra/core/agent';
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';
import { fromMastraAgent, type MastraAgentLike } from '@kuralle-syrinx/mastra';
import { createOpenAI } from '@ai-sdk/openai';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

const agent = new Agent({
  id: 'support',
  name: 'support',
  instructions: 'You are a helpful voice assistant. Keep replies short.',
  model: openai('gpt-4.1-mini'),
});

export const createBridge = (): ReasoningBridge =>
  new ReasoningBridge(fromMastraAgent(agent as unknown as MastraAgentLike));
```

Register the bridge in the `bridge` slot of a `VoiceAgentSession`.

The cast is needed because Mastra's `Agent` type is stricter than the small interface that the adapter uses. It has no effect at run time.

## Things to know

- **History:** `ReasoningBridge` keeps the conversation and sends it with each turn. Do not turn on Mastra memory as well, or messages appear twice.
- **Suspended tools:** when a Mastra tool suspends, the caller hears the prompt and the next answer resumes the run. Pass a `runStore` to `ReasoningBridge` so that the pause survives a restart.
- **Workers:** `@kuralle-syrinx/server-workers-mastra` is a complete example with suspend and resume.

## Documentation

- [Reasoners](https://syrinx.asyncdot.com/reference/reasoner/)
- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/mastra)

## License

MIT
