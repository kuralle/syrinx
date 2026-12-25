# @kuralle-syrinx/tts-core

The engine that [Syrinx](https://github.com/kuralle/syrinx) streaming text-to-speech plugins share. Use it to write a plugin for a provider that Syrinx does not support. It works on Node.js 22 and Cloudflare Workers.

Cartesia, ElevenLabs, Deepgram and Grok already use it. To use one of them, install that provider's package instead.

## Install

```bash
npm install @kuralle-syrinx/tts-core @kuralle-syrinx/core
```

## Use

You write the messages that the provider understands. The engine supplies connection, reconnection, replay, interruption and usage timing.

```ts
import {
  readProviderRetryConfig,
  requireStringConfig,
  type PipelineBus,
  type PluginConfig,
  type VoicePlugin,
} from '@kuralle-syrinx/core';
import {
  attributionKey,
  defaultNodeSocketFactory,
  startStreamingTtsSession,
  type StreamingTtsSession,
  type WireProtocol,
} from '@kuralle-syrinx/tts-core';

interface AcmeMessage {
  id: string;
  audio?: string;
  done?: boolean;
}

const protocol: WireProtocol = {
  attributionFor: (contextId) => ({ key: attributionKey(contextId), contextId }),
  encodeText: (key, text) => [JSON.stringify({ id: key, text })],
  encodeFinish: (contextId) => [JSON.stringify({ id: contextId, finish: true })],
  encodeCancel: (key) => [JSON.stringify({ id: key, cancel: true })],
  encodeClose: () => [],
  decode: (data) => {
    if (typeof data !== 'string') return [];
    const message = JSON.parse(data) as AcmeMessage;
    const key = attributionKey(message.id);
    if (message.audio) {
      const pcm = Uint8Array.from(atob(message.audio), (char) => char.charCodeAt(0));
      return [{ type: 'audio', key, pcm }];
    }
    return message.done ? [{ type: 'context_end', key }] : [];
  },
};

export class AcmeTTSPlugin implements VoicePlugin {
  private session: StreamingTtsSession | null = null;

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.session = await startStreamingTtsSession(bus, {
      protocol,
      provider: { name: 'acme', model: 'acme-tts-1' },
      format: { encoding: 'pcm_s16le', sampleRateHz: 16000, channels: 1 },
      sampleRateHz: 16000,
      url: () => 'wss://tts.example.com/v1/speak',
      headers: { Authorization: `Bearer ${requireStringConfig(config, 'api_key')}` },
      retry: readProviderRetryConfig(config),
      finishTimeoutMs: 2000,
      metricPrefix: 'tts.acme',
      socketFactory: await defaultNodeSocketFactory(),
    });
  }

  async close(): Promise<void> {
    await this.session?.dispose();
    this.session = null;
  }
}
```

On Workers, use `createWorkersSocket` from `@kuralle-syrinx/ws/workers` in place of `defaultNodeSocketFactory()`.

## `WireProtocol`

| Method | Purpose |
|---|---|
| `attributionFor` | Links a Syrinx turn to the provider's ID |
| `encodeText` | Sends text to speak |
| `encodeFinish` | Says that the reply has no more text |
| `encodeCancel` | Stops a reply after an interruption |
| `encodeClose` | Messages to send before closing |
| `decode` | Turns a provider message into events |
| `connected` | Optional. Runs after each connection |
| `finishTimedOut` | Optional. Handles a provider that never says it finished |

`decode` can return `audio`, `utterance_end`, `context_end`, `cancelled`, `error`, `sideband` and `ignore` events. Use `sideband` for word timestamps.

## Documentation

- [Providers](https://syrinx.asyncdot.com/providers/overview/)
- [Text-to-speech](https://syrinx.asyncdot.com/providers/tts/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/tts-core)

## License

MIT
