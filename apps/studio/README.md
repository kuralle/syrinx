# Syrinx Studio

Studio is a browser UI for testing a Syrinx voice agent. You speak or type, and it shows the transcript, tool calls, every message and the latency of each turn.

Try the [hosted version](https://syrinx-studio.mithushancj.workers.dev). It is a static page, so it can also connect to an agent on your machine.

## Prerequisites

- The repository is set up. See [Contributing](../../CONTRIBUTING.md#set-up-the-repository).
- A running agent. The steps below start the example agent, which needs `DEEPGRAM_API_KEY`, `OPENAI_API_KEY`, `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID` in the root `.env`.
- A Chromium-based browser and a microphone.

## Run Studio locally

Run the commands from the repository root.

1. Start the example agent.

   ```bash
   pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless dev:server
   ```

2. In a second terminal, start Studio.

   ```bash
   pnpm --filter @kuralle-syrinx/studio dev
   ```

3. Open `http://localhost:5173`.
4. Keep **Backend** set to **Local** and click **Connect**.
5. Allow the microphone and speak.

**Expected result:** your words appear in the transcript, and you hear a reply.

## Connect to another agent

Put its address in the `ws` parameter:

```text
http://localhost:5173/?ws=ws://127.0.0.1:4173/ws
```

To use the hosted demo agent, set **Backend** to **Hosted (Cloudflare)**.

A page served over HTTPS can reach only `wss://` addresses, or `ws://` on your own machine.

## Scripts

| Command | Purpose |
|---|---|
| `pnpm --filter @kuralle-syrinx/studio dev` | Development server on port 5173 |
| `pnpm --filter @kuralle-syrinx/studio build` | Production build in `dist` |
| `pnpm --filter @kuralle-syrinx/studio preview` | Serve the production build |
| `pnpm --filter @kuralle-syrinx/studio test` | Unit and component tests |
| `pnpm --filter @kuralle-syrinx/studio test:e2e` | Browser test with a recorded microphone |
| `pnpm --filter @kuralle-syrinx/studio hosted-test` | Send a recorded question to the hosted agent |
| `pnpm --filter @kuralle-syrinx/studio run deploy` | Build and deploy to Cloudflare |

`test:e2e` and `hosted-test` call live providers and cost money. [Studio browser verification](./BROWSER-TEST.md) gives the full procedure.

## Deploy

1. Sign in to Cloudflare.

   ```bash
   pnpm --filter @kuralle-syrinx/studio exec wrangler login
   ```

2. Build and deploy.

   ```bash
   pnpm --filter @kuralle-syrinx/studio run deploy
   ```

The Worker is named `syrinx-studio` in `wrangler.jsonc`. Studio contains no keys. The agent it connects to holds them.

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| Connection refused | No agent at the address | Start the agent, then check the address |
| Connected, but no transcript | Wrong microphone, or it is muted | Choose another microphone and check its level |
| A transcript but no reply | The model call failed | Read the `error` message in the event log |
| The agent interrupts itself | Speakers feed the microphone | Use headphones |

## How it is built

Studio uses Vite, React 19, TanStack Router and Tailwind. All voice code comes from [`@kuralle-syrinx/browser-client`](../../packages/browser-client/README.md), over `syrinx.audio.v2` frames.
