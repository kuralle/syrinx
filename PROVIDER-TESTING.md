# Provider testing guide

How to check that a provider or carrier works with Syrinx, from cheapest to most realistic.
Every command here exists in the repo.

## 1. Keys

Put keys in a `.env` at the repo root.

| Variable | Used for |
|---|---|
| `DEEPGRAM_API_KEY` | Deepgram STT and TTS |
| `OPENAI_API_KEY` | OpenAI reasoner, realtime model and TTS |
| `CARTESIA_API_KEY`, `CARTESIA_VOICE_ID` | Cartesia TTS |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` | ElevenLabs STT and TTS |
| `GEMINI_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini TTS, Gemini Live, Google models |
| `XAI_API_KEY` | Grok STT, TTS and realtime |

## 2. The test ladder

### Rung 1 — Package tests (no network, no keys)

```bash
pnpm -r typecheck
pnpm -r test
```

Each provider plugin runs against a local WebSocket or HTTP server that speaks the provider's
protocol. The tests cover connection setup, reconnect and replay, finalize, endpointing,
interruption, usage and errors. The `server-websocket` tests do the same for Twilio, Telnyx
and SmartPBX: framing, codecs, reordering, marks, DTMF, transfer and teardown, on both the
Node and the edge host.

**Does not prove:** that the live provider behaves the way the local server does.

### Rung 2 — Workers runtime (no keys)

```bash
pnpm --filter @kuralle-syrinx/server-workers test
pnpm --filter @kuralle-syrinx/server-workers run verify:edge-bundle
pnpm --filter @kuralle-syrinx/server-workers run wrangler:dry-run
```

The tests boot the Worker in workerd. They compare resampling, G.711 and Opus with the Node
host, and run Silero VAD on a real recording. The bundle check fails if a Node-only
module or run-time WebAssembly compilation reaches the Worker.

### Rung 3 — One live turn (keys, costs money)

```bash
# The example agent: Deepgram STT, OpenAI, Cartesia TTS
pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless turn

# Any agent module, with stage timings
syrinx turn --in ./fixture.wav --agent ./my-agent.ts#createAgent --json
```

To check another provider, export an agent that uses its plugin and pass it to `--agent`. The
command exits with an error when the turn does not finish. The
[CLI README](packages/cli/README.md) lists the exit codes.

### Rung 4 — Live turns in the Workers runtime (keys, costs money)

```bash
pnpm --filter @kuralle-syrinx/server-workers test:live
```

Runs a live `/ws` turn and an emulated Twilio call on `/twilio` inside workerd. Needs
`DEEPGRAM_API_KEY` and `OPENAI_API_KEY`.

### Rung 5 — A deployed Worker

```bash
pnpm --filter @kuralle-syrinx/server-workers exec wrangler deploy
pnpm --filter @kuralle-syrinx/studio hosted-test
```

`hosted-test` streams a recorded question to the hosted Worker and checks the transcript.

### Rung 6 — A real carrier

There is no script for this. Point a Twilio or Telnyx number at the deployed Worker (or a
SmartPBX AI Provider URL at your own `/media-stream` host), place a call, then check the
recording and the `metrics` messages. DTMF decoding by a real IVR, G.722 negotiation on a
trunk, and a live transfer have not been verified in this repo.

## 3. Media performance

```bash
pnpm exec tsx scripts/bench-media-plane.ts
```

Reports the time per audio frame for resampling, G.711, Opus and the media path. No keys are
needed.

## 4. Provider contracts

| Provider | What the plugin relies on |
|---|---|
| Deepgram STT | One socket per session, `KeepAlive` while idle, `Finalize` at the end of a turn, `CloseStream` only at shutdown. [Keep-alive](https://developers.deepgram.com/docs/audio-keep-alive), [CloseStream](https://developers.deepgram.com/docs/close-stream) |
| Deepgram TTS | `Speak` and `Flush` per turn, `Clear` on interruption. Audio carries no turn id, so each `Flushed` closes the oldest open flush. |
| Cartesia TTS | One `context_id` per turn, `continue: false` to finish, `cancel: true` to interrupt. [WebSocket API](https://docs.cartesia.ai/api-reference/tts/websocket) |
| Twilio | `<Connect><Stream>`, PCMU at 8 kHz, 20 ms frames, `mark` and `clear`. [Messages](https://www.twilio.com/docs/voice/media-streams/websocket-messages) |
| Telnyx | Bidirectional RTP mode, PCMU, PCMA, G.722 or L16. Chunks can arrive out of order, so they are held in a small reorder buffer. [Media streaming](https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming) |
| SmartPBX | `/media-stream` with `g711_ulaw`, `pcm16` or `opus`. It has no `mark` or `clear`, so an interruption drops the local queue. |
