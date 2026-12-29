# @kuralle-syrinx/guardrails

Yes/no checks for a [Syrinx](https://github.com/kuralle/syrinx) voice agent. A small decision model answers each question with a probability, in about half a second. It works on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/guardrails @kuralle-syrinx/core
```

`@kuralle-agents/core` is an optional peer dependency. You need version `0.32.0` or later, below `1.0.0`, only for `decisionConfirmation`.

## Use

```ts
import type { Reasoner } from '@kuralle-syrinx/core';
import { guardReasoner, openAiDecisions } from '@kuralle-syrinx/guardrails';

export const withGuardrails = (reasoner: Reasoner, apiKey: string): Reasoner =>
  guardReasoner(reasoner, {
    decide: openAiDecisions({ apiKey }),
    guards: [{
      name: 'legal_advice',
      instructions: 'Does the caller ask for legal advice?',
      message: "I can't give legal advice, but I can book a call with our lawyer.",
    }],
  });
```

A "yes" blocks the reply, and the caller hears `message`.

| Function | What it checks | When the check fails |
|---|---|---|
| `guardReasoner(reasoner, options)` | What the caller said, while the model prepares its reply | The reply is spoken |
| `guardTools(tools, options)` | A tool call, before the tool runs | The tool does not run |
| `decisionConfirmation(options)` | Whether the caller agreed to a Kuralle action | The agent asks again |
| `openAiDecisions(options)` | Connects the three to the OpenAI Decisions API | |
| `workersAiDecisions({ ai: env.AI })` | Connects the three to Clef on Cloudflare Workers AI. Needs no API key | |

`guardReasoner` does not stop a tool that the model starts during the check. Use `guardTools` for actions.

## Options

| Option | Used by | Meaning |
|---|---|---|
| `decide` | all three | The decision model: `openAiDecisions(...)`, `workersAiDecisions(...)` or your own function |
| `guards` | `guardReasoner`, `guardTools` | Questions with a `name`, `instructions`, a `message` and an optional `threshold` (default `0.7`) |
| `tools` | `guardTools` | Names of the tools to guard. Default: all tools with an `execute` function |
| `threshold` | `decisionConfirmation` | The probability that counts as an agreement. Default: `0.7` |
| `timeoutMs` | all three | Default: `1000` for `guardReasoner`, `3000` for the others |
| `onFailure` | `guardReasoner`, `guardTools` | `'allow'` or `'block'`. Default: `'allow'` for `guardReasoner`, `'block'` for `guardTools` |
| `failureMessage` | `guardReasoner` | What the caller hears when a failed check blocks. Default: "Sorry, I can't answer that right now." |

## Documentation

- [Guardrails](https://syrinx.asyncdot.com/guides/guardrails/)
- [Reasoners](https://syrinx.asyncdot.com/reference/reasoner/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/guardrails)

## License

MIT
