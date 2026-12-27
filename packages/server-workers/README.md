# @kuralle-syrinx/server-workers

The reference Cloudflare Worker for [Syrinx](https://github.com/kuralle/syrinx). It runs a complete voice agent, with one Durable Object for each conversation.

Use it as a template. To add voice to a Worker that you already have, use `withVoice` from `@kuralle-syrinx/cf-agents`.

## Deploy

You need a Cloudflare account, `DEEPGRAM_API_KEY`, `OPENAI_API_KEY`, an R2 bucket and a Vectorize index. From the repository root:

```bash
pnpm --filter @kuralle-syrinx/server-workers exec wrangler deploy
```

Follow [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/) for the full procedure, including secrets, checks and rollback.

## Routes

| Route | Purpose |
|---|---|
| `GET /health` | Returns `ok`, with version and location headers |
| `/ws?sessionId=<id>` | Browser voice connection |
| `/twilio?sessionId=<id>` | Twilio Media Streams |
| `/telnyx?sessionId=<id>` | Telnyx Media Streaming. Not certified on live calls |
| `POST /incoming-call` | TwiML for a Twilio call |
| `/telnyx-stream-start` | TeXML or JSON to start a Telnyx stream |
| `GET /recordings?sessionId=<id>` | Lists the recordings of a session |

These routes accept any request. Add authentication before you share the address.

## Configurations

| File | Pipeline |
|---|---|
| `wrangler.jsonc` | Deepgram STT, a Kuralle agent and Deepgram TTS. Voice and turn detection run inside the Worker. Browser and phone |
| `wrangler.realtime.jsonc` | OpenAI Realtime with a Kuralle agent behind it |
| `wrangler.realtime-gemini.jsonc` | Gemini Live with a Kuralle agent behind it |

## Bindings

| Binding | Type |
|---|---|
| `VOICE_CONVERSATIONS`, `TWILIO_VOICE_CONVERSATIONS`, `TELNYX_VOICE_CONVERSATIONS` | Durable Objects |
| `RECORDINGS` | R2 bucket |
| `VECTORIZE` | Vectorize index |

Sessions are created with the `enam` location hint, which asks for eastern North America. Change `LOCATION_HINT` in `src/placement.ts` to use another region.

## Exports

`VoiceConversation`, `TwilioVoiceConversation`, `TelnyxVoiceConversation` and a default `fetch` handler.

## Scripts

| Command | Purpose |
|---|---|
| `pnpm --filter @kuralle-syrinx/server-workers test` | Run the tests in the Workers runtime |
| `pnpm --filter @kuralle-syrinx/server-workers test:live` | Run live turns. Needs keys and costs money |
| `pnpm --filter @kuralle-syrinx/server-workers run verify:edge-bundle` | Check that no Node.js-only code is bundled |
| `pnpm --filter @kuralle-syrinx/server-workers run wrangler:dry-run` | Check the configuration without deploying |
| `pnpm --filter @kuralle-syrinx/server-workers run deploy:realtime` | Deploy the realtime Worker |

## Documentation

- [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/)
- [Twilio](https://syrinx.asyncdot.com/telephony/twilio/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/server-workers)

## License

MIT
