---
title: Telnyx
description: Answer Telnyx calls with a Syrinx voice agent over Media Streaming, with PCMU, PCMA, G.722 or L16 audio.
---

This guide connects a Telnyx call to an agent through Telnyx Media Streaming. Telnyx offers wideband audio, which gives speech recognition more detail than a standard phone codec.

## Prerequisites

- A Telnyx number with a Call Control or TeXML application.
- A public HTTPS address for your server.
- A function that returns a new `VoiceAgentSession`. See [Build a voice agent](/guides/building-a-voice-agent/).

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/server-websocket
```

## Start the media-stream server

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { createTelnyxMediaStreamServer } from '@kuralle-syrinx/server-websocket';

export async function startTelnyx(createSession: () => VoiceAgentSession) {
  return createTelnyxMediaStreamServer({
    port: 8080,
    path: '/telnyx',
    createSession,
    bidirectionalCodec: 'G722',
    callControlCredentials: { apiKey: process.env.TELNYX_API_KEY ?? '' },
  });
}
```

| Option | Default | Meaning |
|---|---|---|
| `bidirectionalCodec` | `PCMU` | Codec for audio sent to the caller |
| `maxInboundReorderFrames` | `4` | Frames held to put late packets back in order |
| `callControlCredentials` | None | Needed only for DTMF and transfer |

`bidirectionalCodec` must match the codec you request from Telnyx in the next step.

## Start the stream

With Call Control, send `streaming_start` after you answer the call:

```bash
curl -X POST "https://api.telnyx.com/v2/calls/<call_control_id>/actions/streaming_start" \
  -H "Authorization: Bearer $TELNYX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "stream_url": "wss://<your-host>/telnyx",
    "stream_track": "inbound_track",
    "stream_bidirectional_mode": "rtp",
    "stream_bidirectional_codec": "G722",
    "stream_bidirectional_sampling_rate": 16000
  }'
```

With TeXML, return this document instead:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Stream url="wss://<your-host>/telnyx" bidirectionalMode="rtp" bidirectionalCodec="G722" bidirectionalSamplingRate="16000" />
</Response>
```

## Choose a codec

| Codec | Rate | Use it for |
|---|---|---|
| `PCMU` (μ-law) | 8000 Hz | North America and Japan |
| `PCMA` (A-law) | 8000 Hz | Most other countries |
| `G722` | 16000 Hz | Better recognition where the route supports it |
| `L16` | 16000 Hz | Uncompressed audio |

Telnyx states the caller's codec in the `start` message. Syrinx rejects a call with an unknown codec, a wrong rate or more than one channel.

## Run on Cloudflare Workers

Use the class from the [Twilio guide](/telephony/twilio/#run-on-cloudflare-workers) with `transport: 'telnyx'`. The agent replies in the codec that the call uses.

The reference Worker includes a `/telnyx-stream-start` route:

| Query parameter | Default | Meaning |
|---|---|---|
| `format` | `texml` | `texml`, or `streaming_start` for the JSON body |
| `codec` | `PCMU` | `PCMU`, `PCMA`, `G722` or `L16` |
| `sampleRate` | From the codec | Sampling rate |
| `sessionId` | Random | Session ID |

## Lost and late packets

Telnyx numbers each media message. Syrinx puts late messages back in order and drops duplicates. It reports `telnyx.media_chunk_gap` and `telnyx.media_chunk_duplicate` as metrics.

## Test status

The Telnyx transport is unit-tested. It is not yet certified on live calls.

## Related pages

- [Codecs, DTMF and transfer](/telephony/codecs-dtmf-transfer/)
- [Deploy on Cloudflare Workers](/guides/deploy-on-cloudflare/)
