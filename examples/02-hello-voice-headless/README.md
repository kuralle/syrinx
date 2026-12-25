# Hello voice, headless

The smallest complete Syrinx agent on Node.js: Deepgram speech-to-text, an OpenAI model and Cartesia text-to-speech. You can test it with a recording or talk to it in a browser.

## Prerequisites

- The repository is set up. See [Contributing](../../CONTRIBUTING.md#set-up-the-repository).
- A `.env` file at the repository root with these keys:

| Key | Used for |
|---|---|
| `DEEPGRAM_API_KEY` | Speech-to-text |
| `OPENAI_API_KEY` | The model |
| `CARTESIA_API_KEY` | Text-to-speech |
| `CARTESIA_VOICE_ID` | The voice |

If a key is missing, the script names it and stops. Every run calls live providers and costs money.

## Run one turn from a recording

Run the commands from the repository root.

```bash
pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless turn
```

**Expected result:** a transcript, a reply, a number of audio bytes above 0, and exit code 0.

## Talk to the agent

1. Build Studio, the browser UI.

   ```bash
   pnpm --filter @kuralle-syrinx/studio build
   ```

2. Start the server.

   ```bash
   pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless dev:server
   ```

3. Open `http://127.0.0.1:4173`, click **Connect** and speak.

## Run your own agent

Pass a module and an export. The export must be a function that returns a `VoiceAgentSession`:

```bash
pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless dev:server --agent ./src/hello-voice-agent.ts#createHelloVoiceAgent
```

A relative path starts from this folder.

## Files

| File | Purpose |
|---|---|
| `src/hello-voice-agent.ts` | Creates the agent and feeds it a recording |
| `src/run-one-turn.ts` | Runs one recording and returns the transcript, reply, audio and timings |
| `scripts/dev-server.ts` | HTTP and WebSocket server for the browser |
| `test/fixtures` | Recordings |

## Test

```bash
pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless test
pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless typecheck
```

The tests use scripted providers and need no keys. Set `RUN_LIVE=1` to add one live turn.

## Next steps

- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Test providers](../../PROVIDER-TESTING.md)
