---
title: Telephony
description: Connect a Syrinx voice agent to phone calls through Twilio, Telnyx or SmartPBX, on Node.js or Cloudflare Workers.
---

A phone carrier streams call audio to your server over a WebSocket. Syrinx accepts that stream and runs the same `VoiceAgentSession` you use in the browser. Your agent code does not change.

## Compare carriers

| | Twilio | Telnyx | SmartPBX |
|---|---|---|---|
| Codecs | μ-law | μ-law, A-law, G.722, L16 | μ-law, PCM16, Opus |
| Node.js | `createTwilioMediaStreamServer` | `createTelnyxMediaStreamServer` | `createSmartPbxMediaStreamServer` |
| Cloudflare Workers | `withVoice`, `transport: 'twilio'` | `withVoice`, `transport: 'telnyx'` | Not supported |
| Default Node path | `/twilio` | `/telnyx` | `/media-stream` |
| Send DTMF and transfer | With credentials | With credentials | Not supported |
| Audio passthrough | Yes | Yes | No |

The Node servers come from `@kuralle-syrinx/server-websocket`. `withVoice` comes from `@kuralle-syrinx/cf-agents`.

## How a call flows

1. A caller dials your number.
2. The carrier sends a webhook to your server.
3. Your server answers with instructions to open a media stream.
4. The carrier connects a WebSocket and sends a `start` message with the audio format.
5. Syrinx checks the format, creates a session and starts streaming both ways.

If the `start` message has a missing or unsupported format, Syrinx rejects the call. It does not guess.

## Protect your endpoints

Anyone who finds a media-stream address can open a session and spend your provider credit. Check the carrier's webhook signature before you return a stream address. The [Twilio guide](/telephony/twilio/#check-the-webhook-signature) shows how.

## What has been tested

| Capability | Status |
|---|---|
| Twilio protocol on Workers | Tested against a deployed Worker with a simulated carrier |
| Telnyx, A-law and G.722 | Unit-tested only |
| DTMF sending, transfer, hang-up and rescue | Tested against a pretend carrier only |

None of these is certified on a live carrier. Call your own number before you send real traffic.

## Related pages

- [Twilio](/telephony/twilio/)
- [Telnyx](/telephony/telnyx/)
- [Codecs, DTMF and transfer](/telephony/codecs-dtmf-transfer/)
