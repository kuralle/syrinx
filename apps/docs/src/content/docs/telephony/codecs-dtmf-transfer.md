---
title: Codecs, DTMF and transfer
description: Telephone codecs, μ-law and A-law passthrough, touch-tone digits and call transfer in Syrinx.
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

If you leave out the summary on a warm transfer, Syrinx calls the server's `warmTransferSummarizer`, if you set one.

Syrinx does not read the summary aloud to the person who answers. Telnyx returns it to your webhook in `client_state`. Twilio has no such field. To announce a caller on Twilio, set `transferRedirectUrl` on the server and return your own TwiML from that address.

## Give Syrinx carrier credentials

DTMF and transfer use the carrier's REST API, so they need credentials:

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

For Telnyx, set `transport: 'telnyx'` and return `callControlCredentials` from `telnyx`. Both functions also accept `warmTransferSummarizer`. `twilio` accepts `transferRedirectUrl`, and `telnyx` accepts `callControlWebhookUrl`.

## Check that a command was sent

Each command publishes `metric.conversation` packets. The names start with `carrier.dtmf_send` or `carrier.transfer`:

| Suffix | Meaning |
|---|---|
| `.built` | The request was prepared |
| `.dispatched` | The carrier answered. The value is the HTTP status |
| `.no_credentials` | Nothing was sent, because credentials are missing |
| `.missing_call_handle` | Nothing was sent, because the call ID is unknown |
| `.error` | The request failed |

A `.dispatched` value outside 200–299 means that the carrier refused the request.

DTMF sending and transfer are unit-tested against the carriers' documented request formats. They are not yet certified on live calls.

## Related pages

- [Twilio](/telephony/twilio/)
- [Telnyx](/telephony/telnyx/)
- [Packets](/reference/packets/)
