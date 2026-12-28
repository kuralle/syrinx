---
title: Codecs, DTMF and transfer
description: Telephone codecs, μ-law and A-law passthrough, touch-tone digits, call transfer with a private briefing, hang-up and rescue in Syrinx.
---

## Supported codecs

| Codec | Rate | Twilio | Telnyx | SmartPBX |
|---|---|---|---|---|
| μ-law (PCMU) | 8000 Hz | Yes | Yes | Yes |
| A-law (PCMA) | 8000 Hz | No | Yes | No |
| G.722 | 16000 Hz | No | Yes | No |
| L16 | 16000 Hz | No | Yes | No |
| PCM16 | 24000 Hz | No | No | Yes |
| Opus | 48000 Hz | No | No | Yes |

Codecs and resampling run in WebAssembly from `@kuralle-syrinx/media-wasm`. The same binary runs on Node.js and Workers.

## Audio passthrough

Normally Syrinx decodes phone audio to PCM16 for your pipeline and encodes the reply. If the provider accepts the carrier's format, Syrinx skips both conversions. This is native `mulaw@8000` or `alaw@8000` passthrough.

Syrinx decides each direction separately when the call starts. It needs an exact match of encoding, rate and channel count.

### Turn it on

Configure your providers for the carrier's format. This example uses μ-law with Deepgram and Cartesia:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';

const session = new VoiceAgentSession({
  plugins: {
    stt: { api_key: process.env.DEEPGRAM_API_KEY, encoding: 'mulaw', sample_rate: 8000 },
    bridge: {},
    tts: {
      api_key: process.env.CARTESIA_API_KEY,
      output_encoding: 'pcm_mulaw',
      sample_rate: 8000,
    },
  },
  endpointingOwner: 'provider_stt',
});
session.registerPlugin('stt', new DeepgramSTTPlugin());
session.registerPlugin('tts', new CartesiaTTSPlugin());
```

Add your `bridge` plugin as usual. For A-law, use `encoding: 'alaw'` and `output_encoding: 'pcm_alaw'`.

### What turns it off

| Direction | Turned off by |
|---|---|
| Both | `mediaPassthrough: false`, or an interaction policy that reads audio |
| Caller to agent | Silero VAD, an audio-based end-of-turn plugin, a recorder, `primarySpeakerBargeInEnabled`, or an inbound processor that needs PCM16 |
| Agent to caller | Background audio, a recorder, or an outbound processor that needs PCM16 |

If something turns off the caller direction, STT receives PCM16. Configure STT for PCM16 in those sessions. In the agent direction Syrinx decodes μ-law and A-law itself, so any TTS setting works.

## Receive touch-tones

Digits that the caller presses arrive as `dtmf.received` packets:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function onDigits(session: VoiceAgentSession, handle: (digit: string) => void): void {
  session.bus.on('dtmf.received', ({ digit }) => handle(digit));
}
```

## Send touch-tones

Push a `dtmf.send` packet, for example to get through another company's phone menu:

```ts
import { Route, dtmfSend, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function pressDigits(session: VoiceAgentSession, digits: string): void {
  session.bus.push(Route.Main, dtmfSend(session.currentContextId, Date.now(), digits));
}
```

Digits can be `0`–`9`, `*` and `#`. Use `w` for a half-second pause and `W` for a one-second pause.

On Twilio, Syrinx sends the digits as `SendDigits` on the live call. Twilio documents that field only for new calls, so it may refuse the request. Test this on your own number before you depend on it.

## Transfer a call

Push a `call.transfer` packet:

```ts
import { Route, callTransfer, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function transferToBilling(session: VoiceAgentSession): void {
  session.bus.push(Route.Main, callTransfer(
    session.currentContextId,
    Date.now(),
    'warm',
    '+15551234567',
    'Caller wants a refund on order 4821. Identity checked.',
  ));
}
```

| Mode | Use it for |
|---|---|
| `warm` | Transfer with a summary of the call |
| `cold` | Transfer with no summary |
| `sip_refer` | Transfer to a SIP address |

The agent finishes speaking before Syrinx asks the carrier to transfer the call.

If you leave out the summary on a warm transfer, Syrinx calls the server's `warmTransferSummarizer`, if you set one. If that function fails, the call is transferred without a summary.

What happens to the summary depends on the carrier:

| Carrier | Warm transfer |
|---|---|
| Twilio with a transfer desk | The person who answers hears the summary in private and presses 1 to take the call |
| Twilio without a transfer desk | The call is transferred. Nobody hears the summary |
| Telnyx | The call is transferred. Telnyx returns the summary to your webhook in `client_state` |

## Brief the person who answers (Twilio)

A transfer desk is a small web page that Twilio calls during a warm transfer:

1. The caller hears ringing.
2. The person who answers hears the summary and "Press 1 to take the call." The caller does not hear this.
3. If the person presses 1, Twilio connects the call.
4. If nobody presses 1, the caller hears "Sorry, nobody could take your call." and goes back to the agent.

The desk says the briefing twice and then hangs up. A voicemail never presses 1, so the caller is never connected to one. The voicemail can still record the briefing. Do not put anything in a summary that must not be left on that phone.

You need two parts: the `transferDesk` option on the voice server, and the desk itself at the same address. Both must use the same Twilio auth token.

### Node.js

This server answers calls at `/twilio` and runs the desk at `/transfer`:

```ts
import { createServer, type IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { createTransferDesk, createTwilioMediaStreamServer } from '@kuralle-syrinx/server-websocket';

const host = 'voice.example.com';
const deskUrl = `https://${host}/transfer`;

export async function startPhone(createSession: () => VoiceAgentSession): Promise<void> {
  const accountSid = process.env.TWILIO_ACCOUNT_SID ?? '';
  const authToken = process.env.TWILIO_AUTH_TOKEN ?? '';
  const desk = createTransferDesk({
    authToken,
    url: deskUrl,
    returnTo: `wss://${host}/twilio`,
  });

  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.startsWith('/transfer/')) {
      response.writeHead(404).end();
      return;
    }
    const answer = await desk.handle(await toWebRequest(request));
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(await answer.text());
  });

  await createTwilioMediaStreamServer({
    server,
    path: '/twilio',
    createSession,
    restCredentials: { accountSid, authToken },
    transferDesk: { url: deskUrl, ringSeconds: 25 },
  });
  server.listen(8080);
}

async function toWebRequest(request: IncomingMessage): Promise<Request> {
  return new Request(new URL(request.url ?? '/', deskUrl), {
    method: 'POST',
    body: await text(request),
  });
}
```

### Cloudflare Workers

Import the desk from `@kuralle-syrinx/server-websocket/edge-twilio`. This Worker answers calls at `/incoming-call` and runs the desk at `/transfer`:

```bash
npm install agents @kuralle-syrinx/cf-agents @kuralle-syrinx/server-websocket \
  @kuralle-syrinx/deepgram @kuralle-syrinx/aisdk @kuralle-syrinx/ws ai @ai-sdk/openai
```

```ts
import { Agent, routeAgentRequest } from 'agents';
import { withVoice } from '@kuralle-syrinx/cf-agents';
import { createTransferDesk } from '@kuralle-syrinx/server-websocket/edge-twilio';
import { DeepgramSTTPlugin, DeepgramTTSPlugin } from '@kuralle-syrinx/deepgram';
import { fromStreamText } from '@kuralle-syrinx/aisdk';
import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';
import { createOpenAI } from '@ai-sdk/openai';

interface Env extends Cloudflare.Env {
  DEEPGRAM_API_KEY: string;
  OPENAI_API_KEY: string;
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
}

const HOST = 'voice.example.com';
const DESK_URL = `https://${HOST}/transfer`;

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
  twilio: (env) => ({
    restCredentials: { accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN },
    transferDesk: { url: DESK_URL },
  }),
}) {}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/transfer/')) {
      const desk = createTransferDesk({
        authToken: env.TWILIO_AUTH_TOKEN,
        url: DESK_URL,
        returnTo: `https://${HOST}/incoming-call`,
      });
      return desk.handle(request);
    }
    if (pathname === '/incoming-call') {
      const callSid = (await request.formData()).get('CallSid');
      return new Response(
        `<Response><Connect><Stream url="wss://${HOST}/agents/phone-agent/${callSid}"/></Connect></Response>`,
        { headers: { 'Content-Type': 'text/xml' } },
      );
    }
    return (await routeAgentRequest(request, env)) ?? new Response('Not found', { status: 404 });
  },
};
```

The binding in `wrangler.jsonc` must be named `PhoneAgent`. See [Deploy on Cloudflare Workers](/guides/deploy-on-cloudflare/) for the rest of the configuration.

### Desk options

| `createTransferDesk` option | Default | Meaning |
|---|---|---|
| `authToken` | Required | The same auth token as `restCredentials` |
| `url` | Required | The public address of the desk, the same as `transferDesk.url` |
| `returnTo` | None | Where the caller goes when nobody takes the call |
| `language` | Twilio's default | Language of every sentence, such as `es-ES` |
| `acceptPrompt` | `Press 1 to take the call.` | Said after the summary |
| `unansweredMessage` | `Sorry, nobody could take your call.` | Said to the caller when nobody takes the call |

| `transferDesk` option | Default | Meaning |
|---|---|---|
| `url` | Required | The public address of the desk |
| `ringSeconds` | `25` | How long the phone rings, from 5 to 600. Twilio adds about 5 seconds |

### Give the caller back to the agent

Set `returnTo` to one of these addresses:

- `https://…`: your voice webhook, the address that answers new calls. Twilio asks it what to do, as it does for a new call.
- `wss://…`: your media-stream address. Twilio opens a new stream to it. Twilio does not support a query string here.

Without `returnTo`, the call ends after the message.

The caller comes back on a new stream, and Syrinx starts a new session. The `callSid` stays the same, so use it as the key of the conversation if the agent must remember what was said. Syrinx does not tell the agent that the transfer failed.

### How the summary is protected

- The summary travels in the desk's address as encrypted text. Nobody can read it from the address or from a log of addresses.
- A copied address is not enough to hear the summary. The desk also checks the call ID that Twilio posts, and answers 403 if it does not match.
- An altered token gets 403. A briefing expires after 15 minutes.
- The desk stores nothing, so any server or Worker isolate can answer.
- Twilio keeps the desk's answers in the Request Inspector of your account. They contain the summary as plain text.
- The `carrier.transfer.built` metric also contains the summary. Remove it before you send metrics to a log.

Twilio accepts at most 4000 characters of TwiML in a transfer request. A summary of 600 characters fits in every language if the desk's address is shorter than about 150 characters. Syrinx cuts a longer summary after the last whole word that fits in 600 characters.

## Use your own TwiML (Twilio)

Set `transferRedirectUrl` to send transfers to your own TwiML, for example to put the caller in a queue with `<Enqueue>`. Syrinx then does not dial the target itself, and Twilio asks your address what to do. If you also set `transferDesk`, warm transfers use the desk and all other transfers use your TwiML.

## Set the ring time and a recording (Telnyx)

| Server option | Meaning |
|---|---|
| `transferRingSeconds` | How long the phone rings, from 5 to 600. Telnyx uses 30 if you leave it out |
| `transferAudioUrl` | A WAV or MP3 file that Telnyx plays when the person answers, before it connects the call |

The recording is the same for every call. Syrinx has no private briefing with "press 1" on Telnyx, because Telnyx reports key presses only to a webhook.

If nobody answers a Telnyx transfer, the caller's call stays open. Telnyx sends `call.hangup` for the other call to your webhook. Set `callControlWebhookUrl` and send the next command from there, or the caller waits in silence.

## End the call

On Telnyx, closing the media stream does not end the phone call. With `callControlCredentials` set, Syrinx sends Telnyx the `hangup` command when the agent ends the call. Without credentials, the call can stay open and silent.

On Twilio, the call ends when the stream closes, or it continues with the TwiML that comes after `<Connect>`. Syrinx sends no command.

## Rescue a call when the agent cannot speak

If a provider fails, the agent can lose its voice. Set `rescue` so that the carrier speaks instead:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { createTelnyxMediaStreamServer } from '@kuralle-syrinx/server-websocket';

export async function startTelnyx(createSession: () => VoiceAgentSession) {
  return createTelnyxMediaStreamServer({
    port: 8080,
    path: '/telnyx',
    createSession,
    callControlCredentials: { apiKey: process.env.TELNYX_API_KEY ?? '' },
    rescue: {
      say: 'Sorry, we have a technical problem. I will connect you to a person.',
      transferTo: '+15551234567',
    },
  });
}
```

| `rescue` option | Meaning |
|---|---|
| `say` | The sentence that the carrier speaks |
| `transferTo` | The phone number or SIP address to call next. Without it, the call ends |
| `language` | Language of the sentence, such as `es-ES` |

Twilio uses the same option with `restCredentials`. On Workers, return `rescue` from the `twilio` or `telnyx` function.

Twilio finishes the sentence before it dials. Telnyx reports the end of speech only to a webhook, and its documentation does not say whether a transfer cuts the sentence off. Syrinx therefore waits for the estimated speaking time: one second, plus 80 milliseconds for each character. Keep the sentence short. Languages that say more with each character, such as Chinese and Japanese, need more time than this estimate, so the sentence may be cut off.

## Give Syrinx carrier credentials

Touch-tones, transfer, rescue and the Telnyx hang-up use the carrier's REST API, so they need credentials:

| Carrier | Server option |
|---|---|
| Twilio | `restCredentials: { accountSid, authToken }` |
| Telnyx | `callControlCredentials: { apiKey }` |

On Node.js, pass the option to the carrier's server. On Workers, return it from the `twilio` or `telnyx` option of `withVoice`, so that the values come from your secrets:

```ts
export class PhoneAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
  transport: 'twilio',
  twilio: (env) => ({
    restCredentials: { accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN },
  }),
  stt,
  tts,
  reasoner,
}) {}
```

For Telnyx, set `transport: 'telnyx'` and return `callControlCredentials` from `telnyx`. Both functions also accept `warmTransferSummarizer` and `rescue`. `twilio` accepts `transferDesk` and `transferRedirectUrl`. `telnyx` accepts `transferRingSeconds`, `transferAudioUrl` and `callControlWebhookUrl`.

## Check that a command was sent

Each command publishes `metric.conversation` packets. The names start with `carrier.dtmf_send`, `carrier.transfer`, `carrier.hang_up` or `carrier.rescue`:

| Suffix | Meaning |
|---|---|
| `.built` | The request was prepared |
| `.dispatched` | The carrier answered. The value is the HTTP status |
| `.no_credentials` | Nothing was sent, because credentials are missing |
| `.missing_call_handle` | Nothing was sent, because the call ID is unknown |
| `.error` | The request could not be prepared, or no answer came back |

A `.dispatched` value from 400 to 499 means that the carrier refused the request. With 500 or more, or with no answer, nobody knows whether the carrier did it.

`carrier.transfer.summary_failed` means that `warmTransferSummarizer` failed. The transfer continues without a summary.

## Test status

Touch-tones, transfer, the transfer desk, hang-up and rescue are tested against a pretend carrier. They have not been tested on a live phone line. Make a test call with your own numbers before you use them with callers.

## Related pages

- [Twilio](/telephony/twilio/)
- [Telnyx](/telephony/telnyx/)
- [Packets](/reference/packets/)
