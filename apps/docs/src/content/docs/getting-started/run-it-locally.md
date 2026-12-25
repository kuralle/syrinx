---
title: Run it locally
description: SOP for running a Syrinx agent on your machine, from a WAV file or with a real microphone.
---

## Purpose and scope

Use this procedure to run a full voice turn on your own machine from the Syrinx repository. It covers two paths:

- **WAV file:** one turn, no microphone and no server.
- **Browser:** a live conversation with your microphone.

Both paths call live providers and cost money. To start from npm packages instead, follow the [Quickstart](/getting-started/quickstart/).

## Prerequisites

- Node.js 22 and pnpm 11. The repository pins `pnpm@11.4.0`; `corepack enable` selects it.
- `DEEPGRAM_API_KEY`, `OPENAI_API_KEY`, `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID`.
- For the browser path, a microphone and a Chromium-based browser.

## Set up the repository

1. Clone the repository.

   ```bash
   git clone https://github.com/kuralle/syrinx.git
   ```

2. Enter it.

   ```bash
   cd syrinx
   ```

3. Install dependencies.

   ```bash
   pnpm install
   ```

4. Create a `.env` file at the repository root with the four keys. Git ignores this file.

## Run a turn from a WAV file

1. Run the example agent.

   ```bash
   pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless turn
   ```

The script feeds a recorded question in 20 ms frames, then 1.5 seconds of silence. The silence matters: turn detection reads the gap after speech.

## Talk to the agent in a browser

1. Build Syrinx Studio, the browser UI.

   ```bash
   pnpm --filter @kuralle-syrinx/studio build
   ```

2. Start the development server.

   ```bash
   pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless dev:server
   ```

3. Open `http://127.0.0.1:4173`.
4. Click **Connect** and allow the microphone.
5. Speak, then stop. The server decides when your turn ends.

### Use your own agent

Pass `--agent <module>#<export>`. The export must be a function with no arguments that returns a `VoiceAgentSession`.

```bash
pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless dev:server --agent /absolute/path/agent.ts#createAgent
```

A relative path resolves from `examples/02-hello-voice-headless`. If the export does not exist, the server stops and lists the exports it found.

### Server settings

| Variable | Default | Purpose |
|---|---|---|
| `SYRINX_DEV_PORT` | `4173` | HTTP and WebSocket port |
| `SYRINX_DEV_HOST` | `127.0.0.1` | Bind address |
| `SYRINX_OBS_DIR` | `/tmp/syrinx-obs` | Folder for the per-session turn trace |

## Verification checks

The WAV path prints a transcript, a reply and a byte count, and exits with code 0:

```text
Feeding 3.2s of audio…

You said:   What's the application deadline for the computer science masters?
Agent said: <a short reply>
Spoken:     <a number above 0> bytes of TTS audio
```

The browser path prints:

```text
Syrinx dev server: http://127.0.0.1:4173
WebSocket endpoint: ws://127.0.0.1:4173/ws
Agent: bundled hello-voice-agent
Turn-taking trace: /tmp/syrinx-obs
```

While it runs, `curl http://127.0.0.1:4173/healthz` reports which agent is loaded.

## Troubleshooting and recovery

| Symptom | Cause | Action |
|---|---|---|
| `Missing env keys: …` | A key is not in the root `.env` | Add the named keys and run again |
| `(no transcript)` | Deepgram returned no final result | Check `DEEPGRAM_API_KEY`. Input must be mono 16 kHz PCM16 |
| Transcript but `(no reply)` | The model call failed | Check `OPENAI_API_KEY`. Subscribe to the session `error` event |
| Reply but no audio | The TTS call failed | Check `CARTESIA_API_KEY` and `CARTESIA_VOICE_ID` |
| The turn never ends | Too little silence after speech | Feed at least one second of silence |
| `EADDRINUSE` | Port 4173 is taken | Set `SYRINX_DEV_PORT` to a free port |

To see why a turn ended, read the newest file in `/tmp/syrinx-obs`. It lists speech boundaries, commits, interruptions and errors.

## Related pages

- [Testing an agent](/reference/testing/)
- [Deploy on Cloudflare](/guides/deploy-on-cloudflare/)
