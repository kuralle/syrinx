# 02 — hello voice, headless

The runnable example the docs point at. "Headless" means the agent is driven by audio
frames pushed from code or a local browser socket, so you can run a full voice turn on a
laptop without a phone number or a deployed server.

## Setup

Put your keys in a `.env` at the **repo root**. The agent needs `DEEPGRAM_API_KEY`,
`OPENAI_API_KEY`, `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID`. The scripts name any key that
is missing and exit.

## Run it

```bash
# One full turn from a WAV fixture: transcript, reply, spoken audio.
pnpm turn

# Talk to the agent from your browser at http://127.0.0.1:4173
pnpm dev:server

# Drive your own agent instead
pnpm dev:server --agent ./src/hello-voice-agent.ts#createHelloVoiceAgent
```

These commands call live providers and cost money.

## Files

| File | What it is |
| --- | --- |
| `src/hello-voice-agent.ts` | The Quickstart agent, with a `main()` that feeds it a fixture. |
| `src/run-one-turn.ts` | `runOneTurn()`: feeds one WAV and returns the transcript, reply, output WAV and stage timings. |
| `scripts/dev-server.ts` | Local HTTP and WebSocket server for the browser. |
| `test/audio-v2-browser-e2e.test.ts` | The browser client and a real session exchange `syrinx.audio.v2` frames. |
| `test/run-one-turn.test.ts` | The turn harness with fake providers, plus one live turn that runs with `RUN_LIVE=1`. |

## Tests

```bash
pnpm test
pnpm typecheck
```

A green `pnpm test` proves the wiring. It does not prove that a provider is healthy; see
[`PROVIDER-TESTING.md`](../../PROVIDER-TESTING.md) for that.
