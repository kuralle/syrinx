---
title: Twilio
description: Answer Twilio calls with a Syrinx voice agent over Media Streams, on Node.js or Cloudflare Workers.
---

This guide connects a Twilio number to an agent through Twilio Media Streams.

## Prerequisites

- A Twilio number with voice support.
- A public HTTPS address for your server.
- A function that returns a new `VoiceAgentSession`. See [Build a voice agent](/guides/building-a-voice-agent/).

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/server-websocket
```

## Start the media-stream server

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { createTwilioMediaStreamServer } from '@kuralle-syrinx/server-websocket';

export async function startTwilio(createSession: () => VoiceAgentSession) {
  return createTwilioMediaStreamServer({
    port: 8080,
    path: '/twilio',
    createSession,
    restCredentials: {
      accountSid: process.env.TWILIO_ACCOUNT_SID ?? '',
      authToken: process.env.TWILIO_AUTH_TOKEN ?? '',
    },
  });
}
```

`restCredentials` is needed only to send DTMF or transfer a call.

## Answer the call webhook

In the Twilio console, set **A call comes in** to `POST https://<your-host>/incoming-call`. Return this TwiML from that route:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://<your-host>/twilio" />
  </Connect>
</Response>
```

Use `<Connect><Stream>`, not `<Start><Stream>`. Only `<Connect>` lets the agent speak back.

## Check the webhook signature

Twilio signs each webhook. Reject requests whose signature does not match. On Workers, import the function from `@kuralle-syrinx/server-websocket/edge-twilio`:

```ts
import { validateTwilioSignature } from '@kuralle-syrinx/server-websocket';

export async function isFromTwilio(
  url: string,
  signature: string | undefined,
  params: Record<string, string>,
): Promise<boolean> {
  return validateTwilioSignature({
    authToken: process.env.TWILIO_AUTH_TOKEN ?? '',
    signature,
    url,
    params,
  });
}
```

`url` must be the public address exactly as Twilio called it. `signature` is the `X-Twilio-Signature` header. `params` holds the posted form fields.

## Run on Cloudflare Workers

Export a Durable Object with `transport: 'twilio'`:

```ts
import { Agent } from 'agents';
import { withVoice } from '@kuralle-syrinx/cf-agents';
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from '@kuralle-syrinx/deepgram';
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';
import { createOpenAI } from '@ai-sdk/openai';

interface Env extends Cloudflare.Env {
  DEEPGRAM_API_KEY: string;
  OPENAI_API_KEY: string;
}

export class PhoneAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  transport: 'twilio',
  stt: (env) => ({
    plugin: new DeepgramSTTPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY, model: 'nova-3' },
  }),
  tts: (env) => ({
    plugin: new DeepgramTTSPlugin(createWorkersSocket),
    config: { api_key: env.DEEPGRAM_API_KEY },
  }),
  reasoner: (env) => fromStreamText({
    model: createOpenAI({ apiKey: env.OPENAI_API_KEY })('gpt-4.1-mini'),
    system: 'You answer the phone. Keep replies short.',
  }),
}) {}
```

Twilio removes the query from the stream address. Put the call's ID in the path instead, for example `wss://<your-host>/twilio/<CallSid>`, and read it with the `sessionId` option.

The reference Worker already includes this class and an `/incoming-call` route. See [Deploy on Cloudflare Workers](/guides/deploy-on-cloudflare/).

## Accepted audio

Twilio sends μ-law, 8000 Hz, one channel. Syrinx rejects a `start` message with any other format.

To forward this audio to the provider unchanged, see [Audio passthrough](/telephony/codecs-dtmf-transfer/#audio-passthrough).

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| The call ends at once | The webhook did not return valid TwiML | Read the error in the Twilio console |
| Silence on both sides | The stream address is not reachable over `wss` | Check the certificate and the path |
| The agent hears you but you hear nothing | `<Start>` was used | Use `<Connect>` |
| Signature checks always fail | A proxy changed the URL | Pass the public URL, not the internal one |
| Gaps in the caller's speech | Lost media messages | Watch the metric `twilio.media_chunk_gap` |

## Related pages

- [Codecs, DTMF and transfer](/telephony/codecs-dtmf-transfer/)
- [Telephony overview](/telephony/overview/)
