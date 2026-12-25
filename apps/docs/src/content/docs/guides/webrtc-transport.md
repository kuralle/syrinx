---
title: Use the WebRTC transport
description: Connect a browser to a Syrinx session over WebRTC with WebRtcClientTransport, WHIP signaling and attachWebRtcSession.
---

WebRTC handles packet loss and changing networks better than a WebSocket. Syrinx supports it on both ends:

- **Browser:** `WebRtcClientTransport` from `@kuralle-syrinx/browser-client`.
- **Server:** `attachWebRtcSession` from `@kuralle-syrinx/server-websocket`, on Node.js and Workers.

**You supply the server-side peer connection.** Syrinx does not include a WebRTC media server. You need a peer library or service that receives the tracks and decodes them to PCM16. If you do not have one, use the [WebSocket client](/reference/browser-client/), which needs nothing extra.

## Connect from the browser

```ts
import {
  SyrinxBrowserClient,
  WebRtcClientTransport,
  WhipSignalingAdapter,
  openMicrophone,
} from '@kuralle-syrinx/browser-client';

export async function startCall(token: string, speaker: HTMLAudioElement): Promise<SyrinxBrowserClient> {
  const microphone = await openMicrophone({ audioMode: 'speech' });

  const client = new SyrinxBrowserClient({
    url: 'https://voice.example.com/whip',
    transport: new WebRtcClientTransport({
      signaling: new WhipSignalingAdapter({ bearerToken: token }),
      localStream: microphone,
      onRemoteStream: (stream) => {
        speaker.srcObject = stream;
        void speaker.play();
      },
      onStats: ({ rttMs, jitterMs, packetsLost }) => console.debug({ rttMs, jitterMs, packetsLost }),
    }),
  });

  client.on((event) => {
    if (event.type === 'message' && event.message.type === 'agent_chunk') console.log(event.message.text);
  });
  client.connect();
  return client;
}
```

Audio travels on the media tracks. Transcripts and control messages use a data channel, with the same messages as the WebSocket transport. Do not also call `sendAudioPcm` when you pass `localStream`, or the server receives the audio twice.

### `WebRtcClientTransport` options

| Option | Default | Meaning |
|---|---|---|
| `signaling` | `new WhipSignalingAdapter()` | Exchanges the SDP offer and answer |
| `localStream` | None | Microphone stream to send |
| `onRemoteStream` | None | Receives the agent's audio stream |
| `rtcConfiguration` | Browser default | STUN and TURN servers |
| `dataChannelLabel` | `syrinx-control` | Name of the control channel |
| `onStats`, `statsIntervalMs` | Off, `5000` | Round trip, jitter and packet loss |
| `peerConnectionFactory` | `RTCPeerConnection` | Custom peer connection |

### WHIP signaling

`WhipSignalingAdapter` sends the offer to `url` with `POST` and `Content-Type: application/sdp`. It expects the SDP answer in the response body. If the response has a `Location` header, closing the client sends `DELETE` to that address.

The transport waits up to two seconds for ICE candidates and sends them in the offer. It does not send later candidates. For another protocol, implement `WebRtcSignalingAdapter`.

## Attach a session on the server

`attachWebRtcSession` connects a started session to your peer through a small bridge object:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { attachWebRtcSession, type WebRtcPeerBridge } from '@kuralle-syrinx/server-websocket';

interface MyPeer {
  sendData(text: string): void;
  playPcm16(pcm16: Uint8Array, sampleRateHz: number): void;
  flushAudio(): void;
  close(): void;
  onPcm16(handler: (pcm16: Uint8Array, sampleRateHz: number) => void): void;
  onData(handler: (text: string) => void): void;
}

export async function hostCall(session: VoiceAgentSession, peer: MyPeer): Promise<void> {
  const bridge: WebRtcPeerBridge = {
    sendControlJson: (payload) => peer.sendData(payload),
    sendAudioPcm16: (pcm16, sampleRateHz) => peer.playPcm16(pcm16, sampleRateHz),
    clearAudio: () => peer.flushAudio(),
    close: () => peer.close(),
  };

  await session.start();
  const call = attachWebRtcSession(session, bridge, { inputSampleRateHz: 16000, outputSampleRateHz: 24000 });
  peer.onPcm16((pcm16, sampleRateHz) => call.onUserAudio(pcm16, sampleRateHz));
  peer.onData((text) => call.onControlMessage(text));
}
```

`MyPeer` stands for your own peer library. On Workers, import `attachWebRtcSession` from `@kuralle-syrinx/server-websocket/edge`.

Implement `clearAudio`. Without it, the caller keeps hearing buffered audio after an interruption. When the peer disconnects, call `call.close()` and then `session.close()`.

## Use Cloudflare Realtime

`exchangeCloudflareRealtimeOffer` publishes a browser's offer to a Cloudflare Realtime app and returns the SDP answer.

```ts
import { exchangeCloudflareRealtimeOffer } from '@kuralle-syrinx/server-websocket/edge';

export async function answerOffer(
  request: Request,
  env: { REALTIME_APP_ID: string; REALTIME_API_TOKEN: string },
): Promise<Response> {
  const { answerSdp, sessionId, tracks } = await exchangeCloudflareRealtimeOffer({
    appId: env.REALTIME_APP_ID,
    apiToken: env.REALTIME_API_TOKEN,
    offerSdp: await request.text(),
  });
  console.log(sessionId, tracks);
  return new Response(answerSdp, { status: 201, headers: { 'content-type': 'application/sdp' } });
}
```

This publishes the caller's tracks. It does not connect them to a Syrinx session. You still need a component that pulls the tracks, decodes the audio and implements `WebRtcPeerBridge`. Keep the API token on the server, and check who is calling before you answer an offer.

## Limits

- A WebRTC session does not resume after a disconnect. The browser must start a new one.
- The server bridge sends and receives PCM16 only.
- The control channel rejects `audio` messages. Send audio on the track.

## Related pages

- [Browser client](/reference/browser-client/)
- [How Syrinx works](/concepts/overview/)
