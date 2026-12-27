# One Kuralle agent for text and voice

A clinic desk that answers chats and calls from the same Durable Object. It remembers a person across both, and books a visit only after the person has heard the details and confirmed.

## Run it

Create `.dev.vars` in this folder:

```bash
OPENAI_API_KEY=...
DEEPGRAM_API_KEY=...
```

Then start it from the repository root:

```bash
pnpm --filter @kuralle-syrinx-example/04-kuralle-text-and-voice dev
```

| Connect to | For |
|---|---|
| `/agents/clinic-desk/<person>` | Text chat |
| `/agents/clinic-desk/<person>?voice` | A call, with the Syrinx browser protocol |

Calls use your OpenAI and Deepgram accounts. The endpoint accepts any connection, so add authentication before you deploy it.

The [guide](https://syrinx.asyncdot.com/guides/kuralle/) explains the code.
