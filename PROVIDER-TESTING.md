# Provider testing

## Purpose and scope

Use this procedure to check that a speech, voice, realtime or phone provider works with Syrinx. The stages run from free local tests to a real phone call. Stop at the first stage that fails, because later stages depend on it.

| Stage | Keys | Cost | Proves |
|---|---|---|---|
| 1. Unit tests | No | Free | The plugin follows the provider's documented protocol |
| 2. Media evaluation | No | Free | The media path survives loss, jitter and provider failure |
| 3. Benchmark | No | Free | Audio processing is fast enough |
| 4. Workers runtime | No | Free | The code runs in Cloudflare's runtime |
| 5. One live turn | Yes | Paid | The real provider accepts the plugin |
| 6. Live Worker turn | Yes | Paid | The provider works from Workers |
| 7. Deployed Worker | Yes | Paid | The deployment works |
| 8. Real phone call | Yes | Paid | The carrier works |

## Prerequisites

- The repository is set up. See [Contributing](./CONTRIBUTING.md#set-up-the-repository).
- For stages 5 to 8, a `.env` file at the repository root with the keys you need:

| Variable | Used by |
|---|---|
| `DEEPGRAM_API_KEY` | Deepgram STT and TTS |
| `OPENAI_API_KEY` | OpenAI models, realtime and TTS |
| `CARTESIA_API_KEY`, `CARTESIA_VOICE_ID` | Cartesia TTS |
| `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` | ElevenLabs STT and TTS |
| `GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` | Gemini TTS, Gemini Live and Google models |
| `XAI_API_KEY` | Grok STT, TTS and realtime |

Git ignores `.env`. Never commit keys or paste them into an issue.

## Steps

### Stage 1: run unit tests

1. Test the provider's package. Replace `deepgram` with its name.

   ```bash
   pnpm --filter @kuralle-syrinx/deepgram test
   ```

2. Test the shared engines.

   ```bash
   pnpm --filter @kuralle-syrinx/stt-core --filter @kuralle-syrinx/tts-core --filter @kuralle-syrinx/realtime test
   ```

3. For a carrier, test the hosts.

   ```bash
   pnpm --filter @kuralle-syrinx/server-websocket test
   ```

The tests start a local server that speaks the provider's protocol. They cannot show that the live provider still behaves the same way.

### Stage 2: run the media evaluation

1. Run the core tests, which include `runMediaPlaneEvaluation`.

   ```bash
   pnpm --filter @kuralle-syrinx/core test
   ```

2. To try your own network conditions, save this as `eval.ts` in `packages/core`:

   ```ts
   import { runMediaPlaneEvaluation } from '@kuralle-syrinx/core';

   console.log(await runMediaPlaneEvaluation({
     lossRate: 0.05,
     burstLossProbability: 0.3,
     minJitterMs: 5,
     maxJitterMs: 60,
     seed: 42,
   }));
   ```

3. Run it, then delete the file.

   ```bash
   pnpm dlx tsx packages/core/eval.ts
   ```

The run uses a virtual clock and scripted providers. `simulatedV2vMs` is not real latency.

### Stage 3: run the benchmark

1. Measure processing time.

   ```bash
   pnpm dlx tsx scripts/bench-media-plane.ts
   ```

### Stage 4: test in the Workers runtime

1. Run the Worker tests.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers test
   ```

2. Check the bundle for code that Workers cannot run.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers run verify:edge-bundle
   ```

3. Check the deployment configuration without deploying.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers run wrangler:dry-run
   ```

### Stage 5: run one live turn

1. Run the example agent, which uses Deepgram, OpenAI and Cartesia.

   ```bash
   pnpm --filter @kuralle-syrinx-example/02-hello-voice-headless turn
   ```

2. For another provider, write a module that exports a `createAgent` function, then test it with the CLI.

   ```bash
   npx @kuralle-syrinx/cli turn --in ./fixture.wav --agent ./my-agent.ts#createAgent --json
   ```

   The input must be a mono, 16 kHz, 16-bit WAV file.

### Stage 6: run a live turn in the Workers runtime

1. Run the live Worker tests. They cover a browser turn and a simulated Twilio call.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers test:live
   ```

### Stage 7: test a deployed Worker

1. Deploy by following [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/).
2. Send a recorded question to the hosted demo Worker.

   ```bash
   pnpm --filter @kuralle-syrinx/studio hosted-test
   ```

3. Test in a browser by following [Studio browser verification](./apps/studio/BROWSER-TEST.md).

### Stage 8: make a real phone call

1. Connect a number by following the [Twilio](https://syrinx.asyncdot.com/telephony/twilio/) or [Telnyx](https://syrinx.asyncdot.com/telephony/telnyx/) guide.
2. Call it. Ask a question, interrupt the reply, then hang up.
3. Listen to the recording and read the metrics.

## Verification checks

| Stage | Pass |
|---|---|
| 1, 2 and 4 | Vitest reports no failed tests, and the command exits with code 0 |
| 2, own profile | `turnCompletionHeldAndMerged` is `true`, `monotonicSequenceValid` is `true` and `failoverRecoveredTurns` is `2` |
| 3 | A result for each case, in microseconds per frame. A 20 ms frame allows 20,000 µs, and the full session path takes about 1.5 µs on a recent laptop |
| 4, bundle | A line that starts with `edge bundle clean:` |
| 5 | A transcript that matches the recording, a reply, and more than 0 bytes of audio |
| 6 | Vitest reports no failed tests |
| 7 | `hosted-test transcript:` and `hosted-test assistant:` lines with sensible text |
| 8 | Both speakers are clear, and the agent stops when interrupted |

## Troubleshooting and recovery

| Symptom | Likely cause | Action |
|---|---|---|
| `401` or category `authentication` | Wrong key, or a key without access to the model | Test the key with the provider's own API |
| `429` or category `rate_limit` | Too many requests or connections | Wait, then lower the number of sessions |
| Unit tests pass but the live turn fails | The provider changed its protocol | Compare the live messages with the test server, then update both |
| A transcript but no reply | The model call failed | Subscribe to the session's `error` event |
| A reply but no audio | Wrong voice ID or audio format | Check the voice and `sample_rate` |
| The turn never ends | Too little silence after the speech | Add at least one second of silence to the recording |
| Noise instead of speech | The encoding does not match the audio | Check [audio passthrough](https://syrinx.asyncdot.com/telephony/codecs-dtmf-transfer/#audio-passthrough) |
| `verify:edge-bundle` fails | A Node.js module reached the Worker | Find the import that the message names |

## Provider contracts

Each plugin depends on this behaviour. Check it first when a provider releases a new API version.

| Provider | Behaviour |
|---|---|
| Deepgram STT | One socket for each session. `KeepAlive` while idle, `Finalize` at the end of a turn, `CloseStream` only at shutdown. [Keep-alive](https://developers.deepgram.com/docs/audio-keep-alive), [CloseStream](https://developers.deepgram.com/docs/close-stream) |
| Deepgram TTS | `Speak` then `Flush` for each sentence, `Clear` on interruption. Audio has no turn ID, so each `Flushed` closes the oldest open flush. One connection accepts 20 `Flush` messages in 60 seconds. [Flush](https://developers.deepgram.com/docs/tts-ws-flush) |
| Cartesia TTS | One `context_id` for each reply. `continue: false` finishes and `cancel: true` interrupts. [WebSocket API](https://docs.cartesia.ai/api-reference/tts/websocket) |
| ElevenLabs TTS | One context for each reply on a shared socket. `sync_alignment=true` returns timing with the audio |
| Twilio | `<Connect><Stream>`, μ-law at 8 kHz, 20 ms frames, `mark` and `clear`. [Messages](https://www.twilio.com/docs/voice/media-streams/websocket-messages) |
| Telnyx | RTP mode with PCMU, PCMA, G.722 or L16. Messages can arrive out of order. [Media streaming](https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming) |
| SmartPBX | `/media-stream` with `g711_ulaw`, `pcm16` or `opus`. It has no `mark` or `clear`, so an interruption drops the local queue |

## Related pages

- [Provider options](https://syrinx.asyncdot.com/providers/overview/)
- [Testing an agent](https://syrinx.asyncdot.com/reference/testing/)
