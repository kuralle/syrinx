# create-syrinx-agent

Creates a [Syrinx](https://github.com/kuralle/syrinx) voice agent project. You choose the providers, and it writes a project with only those packages.

Needs Node.js 22, or 22.19 for a Cloudflare project.

## Use

```bash
npx create-syrinx-agent my-agent --stt deepgram --reasoner aisdk --tts cartesia
```

A cascade needs `--stt`, `--reasoner` and `--tts`. If you leave one out, the command stops and names the missing flag. It never asks questions.

Then, in the new folder:

1. Copy `.env.example` to `.env` and add your keys.
2. Run `npm run dev`. It prints a `ws://` address.
3. Open [Syrinx Studio](https://syrinx-studio.mithushancj.workers.dev/?ws=ws://127.0.0.1:4173/ws) in Chrome, click **Connect** and speak.

## Choose a pipeline

| Flag | Values |
|---|---|
| `--stt` | `deepgram`, `google`, `elevenlabs`, `grok` |
| `--tts` | `cartesia`, `elevenlabs`, `gemini`, `openai-tts`, `grok` |
| `--reasoner` | `aisdk`, `kuralle`, `mastra` |
| `--vad` | `silero-vad` |
| `--endpointing` | `turn-detector`. Also adds `silero-vad`, which it needs |
| `--realtime` | `realtime`, `grok`. Cannot be combined with the flags above |

## Choose where it runs

| Flag | Values | Default |
|---|---|---|
| `--transport` | `browser`, `twilio`, `telnyx`, `smartpbx` | `browser` |
| `--runtime` | `node`, `cloudflare` | `node` |

SmartPBX does not run on Cloudflare, so that combination is refused. Telnyx on Cloudflare prints a warning, because it has not been tested on live calls.

## Other flags

| Flag | Effect |
|---|---|
| `--preset phone` | Deepgram, AI SDK, Cartesia and Twilio on Node.js. Other flags override it |
| `--name <name>` | Project name |
| `--yes` | Accept defaults for optional flags |
| `--no-install` | Do not install packages |
| `--dry-run` | List the files without writing them |

## What you get

| File | Purpose |
|---|---|
| `src/agent.ts` | `createAgent()`, which builds your session |
| `scripts/dev-server.ts` | Local voice server for `npm run dev` |
| `.env.example` | The keys that your providers need |
| `AGENTS.md` | Instructions for AI coding assistants |
| `src/index.ts`, `wrangler.jsonc` | The Worker, with `--runtime cloudflare` |

| Script | Purpose |
|---|---|
| `npm run dev` | Start the local voice server |
| `npm run dev:worker`, `npm run deploy` | Run or publish the Worker, with `--runtime cloudflare` |
| `npm run check:typecheck` | Check types |
| `npm run check:text` | Send a typed message |
| `npm run check:turn` | Send a recording saved from Studio in `test/fixtures` |

The last two call live providers and cost money.

## One Kuralle agent for calls and chats

With `--reasoner kuralle --runtime cloudflare`, the Worker answers text chats at `/agents/voice-agent/<person>` and calls at `/agents/voice-agent/<person>?voice`. The agent remembers both. See the [Kuralle guide](https://syrinx.asyncdot.com/guides/kuralle/).

## Documentation

- [Quickstart](https://syrinx.asyncdot.com/getting-started/quickstart/)
- [Providers](https://syrinx.asyncdot.com/providers/overview/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/create-syrinx-agent)

## License

MIT
