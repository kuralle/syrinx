---
title: Deploy on Cloudflare Workers
description: SOP for deploying Syrinx to Cloudflare Workers with US-East Durable Object placement and live verification.
---

## Purpose and scope

Use this procedure to deploy a Syrinx voice agent to Cloudflare Workers and check that it works. Each conversation runs in its own Durable Object.

It covers the reference Workers in `packages/server-workers` of the Syrinx repository. To add voice to your own Worker, see [Add voice to your own Worker](#add-voice-to-your-own-worker).

| Worker | Config file | Pipeline |
|---|---|---|
| Cascade and phone | `wrangler.jsonc` | Deepgram STT, Kuralle agent on OpenAI, Deepgram TTS |
| Realtime (OpenAI) | `wrangler.realtime.jsonc` | OpenAI Realtime front, Kuralle agent behind it |
| Realtime (Gemini) | `wrangler.realtime-gemini.jsonc` | Gemini Live front, Kuralle agent behind it |

## Prerequisites

- A Cloudflare account. The Workers Paid plan is recommended for production.
- Permission to deploy Workers, create R2 buckets and create Vectorize indexes.
- Node.js 22, pnpm 11 and a clone of `https://github.com/kuralle/syrinx`, with `pnpm install` done.
- `DEEPGRAM_API_KEY` and `OPENAI_API_KEY`. The Gemini Worker also needs `GEMINI_API_KEY`.

The Workers accept any connection by default, and each connection spends provider credit. Plan your access control before you share the address.

## Steps

Run every command from the repository root.

1. Sign in to Cloudflare.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers exec wrangler login
   ```

2. Create the recordings bucket.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers exec wrangler r2 bucket create syrinx-voice-recordings
   ```

3. Create the knowledge index that the reference agent searches.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers exec wrangler vectorize create kuralle-university-kb --dimensions=1536 --metric=cosine
   ```

   The Worker starts with an empty index, but the agent has no facts to use. `apps/kuralle-edge-vectorize` has the Worker that fills it.

4. Confirm the placement settings. `wrangler.jsonc` must contain:

   ```json
   "placement": { "mode": "smart" }
   ```

   `packages/server-workers/src/placement.ts` must set `LOCATION_HINT` to `enam`.

5. Check the bundle.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers run verify:edge-bundle
   ```

6. Deploy the cascade Worker.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers exec wrangler deploy
   ```

7. Add the Deepgram key.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers exec wrangler secret put DEEPGRAM_API_KEY
   ```

8. Add the OpenAI key.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers exec wrangler secret put OPENAI_API_KEY
   ```

9. Optional: deploy the realtime Worker.

   ```bash
   pnpm --filter @kuralle-syrinx/server-workers run deploy:realtime
   ```

10. Optional: add its key. Secrets belong to one Worker, so the realtime Worker needs its own.

    ```bash
    pnpm --filter @kuralle-syrinx/server-workers exec wrangler secret put OPENAI_API_KEY -c wrangler.realtime.jsonc
    ```

### How US-East placement works

The voice session makes many calls to provider APIs. Running it near those APIs shortens each call. Two settings help:

- **`locationHint: "enam"`** asks Cloudflare to create each Durable Object in eastern North America. The Worker passes it on every `get()`. The session runs here, so this setting matters most.
- **Smart Placement** lets Cloudflare move the Worker that routes requests. Cloudflare can take 15 minutes or more to analyse traffic before it acts.

The hint is a request, not a guarantee. It applies only when an object is first created. To serve callers elsewhere, change `LOCATION_HINT` to another [Durable Object location](https://developers.cloudflare.com/durable-objects/reference/data-location/).

## Verification checks

Replace `<worker>` with your Worker's host name.

1. Check health.

   ```bash
   curl -i https://<worker>/health
   ```

   Expect status `200`, the body `ok` and these headers:

   ```text
   x-syrinx-colo: <three-letter code>
   x-syrinx-location-hint: enam
   x-syrinx-version: <the version you deployed>
   ```

   `x-syrinx-colo` shows where your request entered Cloudflare, not where the session runs. `x-syrinx-location-hint` shows the configured hint, not the actual location.

2. Hold a conversation. Open the address below, click **Connect** and speak.

   ```text
   https://syrinx-studio.mithushancj.workers.dev/?ws=wss://<worker>/ws
   ```

   Expect your words in the transcript and a spoken reply.

3. Check the recording. Use the session ID shown in Studio.

   ```bash
   curl "https://<worker>/recordings?sessionId=<id>"
   ```

   After the call ends, expect a JSON list with `user.wav`, `assistant.wav`, `conversation.wav` and `manifest.json`.

4. Check the phone webhook.

   ```bash
   curl -X POST "https://<worker>/incoming-call?CallSid=test"
   ```

   Expect TwiML that contains `<Stream url="wss://<worker>/twilio/test" />`.

### Reference measurements

These come from the reference deployment on 2026-12-25, with a client in Sri Lanka. About 0.3 seconds of each figure is network round trip to the Durable Object. The samples are small, so treat them as a guide.

| Measurement | Median |
|---|---|
| Cascade: end of speech to first audio | 3.3 s |
| Realtime: end of speech to first audio | 1.5 s |
| Interruption: request to audio cleared | 271 ms |

## Troubleshooting and recovery

| Symptom | Cause | Action |
|---|---|---|
| Deploy fails on the R2 or Vectorize binding | The bucket or index does not exist | Repeat steps 2 and 3, or change the names in `wrangler.jsonc` |
| `/health` works but a session ends at once | A secret is missing | Run `wrangler secret list` in `packages/server-workers`, then repeat steps 7 and 8 |
| Error `DEEPGRAM_API_KEY is required to start a live voice session` | The secret is missing or empty | Repeat step 7 |
| `/recordings` returns 404 | No `RECORDINGS` binding, or no `sessionId` | Check the binding and the query |
| The first reply is slow | A cold start | Try a second turn before you investigate |
| `x-syrinx-version` shows an old version | The new version is not live, or the constant was not updated | Deploy again and check `placement.ts` |

To see live errors:

```bash
pnpm --filter @kuralle-syrinx/server-workers exec wrangler tail
```

To go back to the previous version:

```bash
pnpm --filter @kuralle-syrinx/server-workers exec wrangler rollback
```

A rollback does not undo Durable Object migrations, secrets or stored data.

## Routes of the reference Worker

| Route | Purpose |
|---|---|
| `/ws?sessionId=<id>` | Browser voice over `syrinx.audio.v2` |
| `/twilio/<id>` | Twilio Media Streams |
| `/telnyx?sessionId=<id>` | Telnyx Media Streaming |
| `/incoming-call` | Returns TwiML that points at `/twilio/<CallSid>`, or says that all lines are busy |
| `/telnyx-stream-start` | Returns TeXML, or JSON with `?format=streaming_start` |
| `/recordings?sessionId=<id>` | Lists recording files |
| `/health` | Health check |

The realtime Workers have only `/ws` and `/health`.

## Add voice to your own Worker

`withVoice` adds a voice pipeline to a Cloudflare `Agent` class.

```bash
npm install agents @kuralle-syrinx/cf-agents @kuralle-syrinx/deepgram @kuralle-syrinx/cartesia \
  @kuralle-syrinx/aisdk @kuralle-syrinx/ws ai @ai-sdk/openai
```

```ts
import { Agent, routeAgentRequest } from 'agents';
import { withVoice } from '@kuralle-syrinx/cf-agents';
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';
import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';
import { createOpenAI } from '@ai-sdk/openai';

interface Env extends Record<string, unknown> {
  DEEPGRAM_API_KEY: string;
  CARTESIA_API_KEY: string;
  OPENAI_API_KEY: string;
}

export class VoiceAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  stt: (env) => ({
    plugin: new DeepgramSTTPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY, model: 'nova-3', sample_rate: 16000 },
  }),
  tts: (env) => ({
    plugin: new CartesiaTTSPlugin(createWorkersSocket),
    config: { api_key: env.CARTESIA_API_KEY, sample_rate: 16000 },
  }),
  reasoner: (env) => fromStreamText({
    model: createOpenAI({ apiKey: env.OPENAI_API_KEY })('gpt-4.1-mini'),
    system: 'You are a helpful voice assistant. Keep your replies short.',
  }),
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await routeAgentRequest(request, env, { locationHint: 'enam' });
    return response ?? new Response('Not found', { status: 404 });
  },
};
```

In `wrangler.jsonc`, set `"compatibility_flags": ["nodejs_compat"]`, bind the class as a Durable Object, and list it under `new_sqlite_classes` in `migrations`.

With `routeAgentRequest`, a class bound as `VoiceAgent` answers at `/agents/voice-agent/<name>`. A complete Worker is in [`examples/03-cf-agent-voice`](https://github.com/kuralle/syrinx/tree/main/examples/03-cf-agent-voice).

Conversation history is stored in the Agent's SQLite database, so it survives eviction. Set `durableHistory: false` to keep it in memory only.

### Limit the number of calls

Each call runs in its own Durable Object, so no object sees all calls. `CallCounter` is one more Durable Object that counts them:

```ts
import { Agent } from 'agents';
import { withVoice } from '@kuralle-syrinx/cf-agents';
import type { CallCounter } from '@kuralle-syrinx/cf-agents/call-counter';

export { CallCounter } from '@kuralle-syrinx/cf-agents/call-counter';

interface Env extends Cloudflare.Env {
  CALL_COUNTER: DurableObjectNamespace<CallCounter>;
}

export const callLimit = (env: Env) => ({ counter: env.CALL_COUNTER.getByName('all'), maxCalls: 50 });

export class LimitedAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  callLimit,
  // stt, tts and reasoner as above
}) {}
```

Bind `CallCounter` as `CALL_COUNTER` and add it to `new_sqlite_classes` in a new migration.

- **Browser calls** above the limit get an `error` message with the category `call_refused`, and the socket closes with code `1013`.
- **Phone calls** should hear a sentence instead. In your `/incoming-call` route, compare `await callLimit(env).counter.activeCalls()` with `maxCalls`, and answer with `<Say>` when the lines are full. The reference Worker does this.
- **A limit for each customer** needs only another name: `getByName(customerId)`.
- **A browser that disconnects** keeps its place for 15 seconds, so that it can come back to the same call.
- **A call whose Worker stopped** frees its place after 90 seconds.
- **If the counter does not answer**, the call is taken and an error is logged.

In the reference Worker, set the variable `MAX_CONCURRENT_CALLS`.

## Related pages

- [Twilio](/telephony/twilio/) and [Telnyx](/telephony/telnyx/)
- [Recording a call](/reference/recording/)
- [Testing an agent](/reference/testing/)
