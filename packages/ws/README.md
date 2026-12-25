# @kuralle-syrinx/ws

The WebSocket client that [Syrinx](https://github.com/kuralle/syrinx) uses to reach speech and model providers. It reconnects, replays unfinished messages in order and checks that a new connection works before trusting it.

It works on Node.js 22, Cloudflare Workers and browsers.

## Install

```bash
npm install @kuralle-syrinx/ws
```

Most projects need only the socket factories.

## Pass a socket factory to a provider

| Runtime | Import |
|---|---|
| Node.js | `createNodeWsSocket` from `@kuralle-syrinx/ws/node` |
| Cloudflare Workers | `createWorkersSocket` from `@kuralle-syrinx/ws/workers` |

Provider plugins use Node.js by default. On Workers, pass the factory:

```ts
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';
import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';

export const stt = new DeepgramSTTPlugin(createWorkersSocket);
```

The Workers factory connects with `fetch`, because the standard `WebSocket` constructor there cannot send an `Authorization` header.

## Use the connection directly

`WebSocketConnection` comes from the package root:

```ts
import { VOICE_PROVIDER_RETRY_CONFIG } from '@kuralle-syrinx/core';
import { WebSocketConnection } from '@kuralle-syrinx/ws';
import { createNodeWsSocket } from '@kuralle-syrinx/ws/node';

export const connection = new WebSocketConnection({
  url: () => 'wss://api.example.com/stream',
  headers: { Authorization: `Bearer ${process.env.API_KEY}` },
  socketFactory: createNodeWsSocket,
  retry: VOICE_PROVIDER_RETRY_CONFIG,
  maxReconnectAttempts: 5,
  replayBufferSize: 64,
  onMessage: (data) => console.log(data),
  onUnrecoverable: (error) => console.error(error),
});
```

## Subpaths

| Path | Contents |
|---|---|
| `.` | `WebSocketConnection`, `SocketFactory`, `ManagedSocket` |
| `./node` | `createNodeWsSocket`, `createNodeInboundSocket` |
| `./workers` | `createWorkersSocket`, `createWorkersInboundSocket` |
| `./web` | `createWebSocketAdapter`, `wrapWebSocket` |
| `./realtime` | `RealtimeSocket`, used by realtime adapters |

## Documentation

- [Providers](https://syrinx.asyncdot.com/providers/overview/)
- [Deploy on Cloudflare Workers](https://syrinx.asyncdot.com/guides/deploy-on-cloudflare/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/ws)

## License

MIT
