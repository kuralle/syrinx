# @kuralle-syrinx/stt-core

The engine that [Syrinx](https://github.com/kuralle/syrinx) speech-to-text plugins share. Use it to write a plugin for a provider that Syrinx does not support. It works on Node.js 22 and Cloudflare Workers.

To use Deepgram, ElevenLabs, Google or Grok, install that provider's package instead.

## Install

```bash
npm install @kuralle-syrinx/stt-core @kuralle-syrinx/core
```

## Use

You write the messages that the provider understands. The engine supplies connection, reconnection, replay, transcripts and usage reports.

```ts
import {
  readProviderRetryConfig,
  requireStringConfig,
  type PipelineBus,
  type PluginConfig,
  type VoicePlugin,
} from '@kuralle-syrinx/core';
import {
  defaultNodeSocketFactory,
  startStreamingSttSession,
  type StreamingSttSession,
  type SttWireProtocol,
} from '@kuralle-syrinx/stt-core';

const createProtocol = (): SttWireProtocol => {
  let contextId = '';
  return {
    encodeFinalize: (id) => {
      contextId = id;
      return [JSON.stringify({ type: 'finalize' })];
    },
    decode: (data) => {
      if (typeof data !== 'string') return [];
      const message = JSON.parse(data) as { text?: string; final?: boolean };
      if (!message.text) return [];
      return [{ type: message.final ? 'final' : 'interim', contextId, text: message.text }];
    },
  };
};

export class AcmeSTTPlugin implements VoicePlugin {
  private session: StreamingSttSession | null = null;

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    this.session = await startStreamingSttSession(bus, {
      protocol: createProtocol(),
      provider: { name: 'acme', model: 'acme-stt-1' },
      url: () => 'wss://stt.example.com/v1/listen',
      headers: { Authorization: `Bearer ${requireStringConfig(config, 'api_key')}` },
      retry: readProviderRetryConfig(config),
      socketFactory: await defaultNodeSocketFactory(),
      emitEosOnFinal: true,
    });
  }

  async close(): Promise<void> {
    await this.session?.dispose();
    this.session = null;
  }
}
```

On Workers, use `createWorkersSocket` from `@kuralle-syrinx/ws/workers` in place of `defaultNodeSocketFactory()`.

## `SttWireProtocol`

| Method | Required | Purpose |
|---|---|---|
| `encodeFinalize` | Yes | Ask for the final transcript |
| `decode` | Yes | Turn a provider message into events |
| `encodeAudio` | No | Wrap audio. The default sends raw bytes |
| `onOpen` | No | Messages to send after connecting |
| `encodeClose` | No | Messages to send before closing |
| `encodeReconfigure` | No | Apply an `stt.reconfigure` packet |
| `isReady` | No | Hold audio until the provider is ready |
| `onConnectionLost` | No | Reset your state after a drop |

`decode` can return `interim`, `final`, `partial`, `speech_started`, `eos_interim`, `eos_retracted`, `turn_complete`, `error` and `ignore` events.

Subscribe to `stt.audio`, not `user.audio_received`. The engine already does this. Listening to both sends each frame twice.

## Documentation

- [Providers](https://syrinx.asyncdot.com/providers/overview/)
- [Packets](https://syrinx.asyncdot.com/reference/packets/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/stt-core)

## License

MIT
