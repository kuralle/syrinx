# @kuralle-syrinx/server-workers-mastra

A reference Cloudflare Worker that runs a [Mastra](https://mastra.ai) agent with [Syrinx](https://github.com/kuralle/syrinx). It shows how a tool can pause, ask the caller a question and continue later, even if the Durable Object was evicted in between.

It handles text turns over HTTP. For live audio, see `@kuralle-syrinx/server-workers`.

## Prerequisites

- A Cloudflare account on the Workers Paid plan. Mastra makes the bundle larger than the free plan allows.
- `OPENAI_API_KEY`. Without it, the Worker uses a scripted model for tests.

## Deploy

1. Deploy the Worker from the repository root.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers-mastra exec wrangler deploy
   ```

2. Add the key.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers-mastra exec wrangler secret put OPENAI_API_KEY
   ```

3. Check it. Expect status `200`.

   ```bash
   curl -i https://<worker>/health
   ```

## Routes

| Route | Purpose |
|---|---|
| `GET /health` | Health check |
| `/suspend?contextId=<id>` | Runs a turn that pauses in a tool |
| `POST /resume?contextId=<id>` | Continues it. Body: `{ "userText": "yes" }` |

The routes accept any request. Add authentication before you share the address.

## How resume works

1. The Mastra tool suspends. Mastra saves a snapshot in the Durable Object's SQLite database.
2. `DurableObjectRunStore` saves which run belongs to the conversation.
3. The next answer looks up that run and resumes it from the snapshot.

`DurableObjectRunStore` implements `RunStore` from `@kuralle-syrinx/aisdk`. An alarm removes old entries.

## Limits

- `nodejs_compat` is required.
- Mastra features that use the file system do not work on Workers.

## Test

```bash
pnpm --filter @kuralle-syrinx/server-workers-mastra test
```

The test in the Workers runtime is slower and separate. It uses a scripted model and needs no key:

```bash
pnpm --filter @kuralle-syrinx/server-workers-mastra test:edge
```

## Documentation

- [Reasoners](https://syrinx.asyncdot.com/reference/reasoner/)
- [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/server-workers-mastra)

## License

MIT
