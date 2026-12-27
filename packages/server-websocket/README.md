# @kuralle-syrinx/server-websocket

Hosts [Syrinx](https://github.com/kuralle/syrinx) voice agents for browsers, phone carriers and WebRTC peers. The main entry point is for Node.js 22. The `/edge` subpaths run on Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/server-websocket @kuralle-syrinx/core
```

## Serve browsers

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { createVoiceWebSocketServer, installGracefulShutdown } from '@kuralle-syrinx/server-websocket';

export async function serve(createSession: () => VoiceAgentSession) {
  const server = await createVoiceWebSocketServer({
    port: 4173,
    path: '/ws',
    createSession,
    authorize: (request) => request.headers.origin === 'https://app.example.com',
    maxConcurrentSessions: 100,
  });
  installGracefulShutdown(server);
  return server;
}
```

Connect with `SyrinxBrowserClient` from `@kuralle-syrinx/browser-client`. The server starts each session for you.

Without `authorize`, anyone can connect and spend your provider credit. An `Origin` check alone does not stop other programs, so also check a session token.

## Serve phone carriers

| Function | Default path | Audio |
|---|---|---|
| `createTwilioMediaStreamServer` | `/twilio` | μ-law |
| `createTelnyxMediaStreamServer` | `/telnyx` | μ-law, A-law, G.722, L16 |
| `createSmartPbxMediaStreamServer` | `/media-stream` | μ-law, PCM16, Opus |

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';
import { createTwilioMediaStreamServer } from '@kuralle-syrinx/server-websocket';

export const serveTwilio = (createSession: () => VoiceAgentSession) =>
  createTwilioMediaStreamServer({ port: 8080, path: '/twilio', createSession });
```

Use `validateTwilioSignature` to check webhooks. Carrier servers have no `authorize` option.

To send touch-tones or transfer calls, set `restCredentials` for Twilio or `callControlCredentials` for Telnyx. These features are unit-tested but not certified on live calls.

## Main options

| Option | Default | Meaning |
|---|---|---|
| `createSession` | Required | Returns a new session that has not started |
| `maxConcurrentSessions` | No limit | Refuse connections above this number |
| `maxSessionDurationMs` | 30 minutes | Longest call |
| `resumeWindowMs` | `15000` | Time to resume after a drop. Browser only |
| `heartbeatIntervalMs` | `30000` | Ping interval |
| `backgroundAudio` | None | Room sound, and typing while the caller waits. See [Background sound](https://syrinx.asyncdot.com/guides/background-sound/) |
| `onTransportMetric` | None | Receives transport metrics |

## Other exports

- `attachWebRtcSession` and `WebRtcSessionHost` run a session over a WebRTC peer that you supply.
- `exchangeCloudflareRealtimeOffer` sets up a Cloudflare Realtime connection.

## Subpaths

| Path | Contents |
|---|---|
| `./edge` | Browser transport for Workers |
| `./edge-twilio`, `./edge-telnyx` | Carrier transports for Workers |
| `./session-store` | Session resume storage |

On Workers, use `withVoice` from `@kuralle-syrinx/cf-agents`. It calls these for you.

## Documentation

- [Quickstart](https://syrinx.asyncdot.com/getting-started/quickstart/)
- [Telephony](https://syrinx.asyncdot.com/telephony/overview/)
- [WebRTC transport](https://syrinx.asyncdot.com/guides/webrtc-transport/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/server-websocket)

## License

MIT
