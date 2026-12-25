# @kuralle-syrinx/core

The engine of [Syrinx](https://github.com/kuralle/syrinx), an open-source TypeScript toolkit for real-time voice agents. It runs one conversation: it moves audio, decides when turns start and end, and handles interruptions.

Runs on Node.js 22 and Cloudflare Workers.

## Install

```bash
npm install @kuralle-syrinx/core
```

You also need provider plugins and a transport. The fastest start is [`create-syrinx-agent`](https://www.npmjs.com/package/create-syrinx-agent).

## Use

Create a session, register a plugin for each slot, then start it:

```ts
import { VoiceAgentSession, type VoicePlugin } from '@kuralle-syrinx/core';

export async function run(stt: VoicePlugin, bridge: VoicePlugin, tts: VoicePlugin) {
  const session = new VoiceAgentSession({
    plugins: {
      stt: { api_key: process.env.STT_API_KEY, sample_rate: 16000 },
      bridge: {},
      tts: { api_key: process.env.TTS_API_KEY, sample_rate: 16000 },
    },
    endpointingOwner: 'provider_stt',
  });
  session.registerPlugin('stt', stt);
  session.registerPlugin('bridge', bridge);
  session.registerPlugin('tts', tts);

  session.on('user_input_final', (event) => console.log(event));
  session.on('error', ({ stage, message }) => console.error(stage, message));
  await session.start();
  return session;
}
```

Syrinx transports call `start()` for you. Call it yourself only when you run a session without a transport.

## Plugin slots

| Slot | Purpose |
|---|---|
| `stt` | Speech-to-text |
| `vad` | Voice activity detection |
| `eos` | End-of-turn detection |
| `bridge` | Your LLM or agent |
| `tts` | Text-to-speech |
| `realtime` | A speech-to-speech model, in place of the others |

## Main exports

| Export | Purpose |
|---|---|
| `VoiceAgentSession` | Runs one conversation |
| `Reasoner`, `ReasoningPart` | The contract between Syrinx and your agent |
| `HedgedReasoner`, `RoutingReasoner` | Combine several reasoners |
| `createTalkerThinkerReasoner`, `TALKER_THINKER_PROMPT_MIXIN` | Let a fast talker speak while a slower thinker works |
| `BackgroundThinker` | Run a reasoner beside the call and speak its answer when the line is quiet |
| `boundPromptCacheKey` | Shorten a prompt cache key to 64 characters |
| `SttFailoverPool`, `TtsFailoverPool`, `DuplexFailoverPool` | Switch provider during a call |
| `ProviderCircuitBreaker` | Keep a failing provider out of use |
| `PlayoutLedger` | Work out which words the caller heard |
| `MediaPlane`, `AudioProcessor` | Change audio on its way in or out |
| `PipelineBusImpl`, `Route` | The packet bus |
| `runMediaPlaneEvaluation` | Test the media path with simulated faults |
| `MetricsExporter`, `costOf`, `SpendCapGuard` | Metrics, cost and spend limits |

| Subpath | Contents |
|---|---|
| `@kuralle-syrinx/core/audio` | Codecs, resampling and WAV helpers |
| `@kuralle-syrinx/core/testing` | `pushPacket` and `collectPackets` |

## Write a reasoner

```ts
import type { Reasoner } from '@kuralle-syrinx/core';

export const echo: Reasoner = {
  async *stream(turn) {
    const text = `You said: ${turn.userText}`;
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: 'stop', text };
  },
};
```

Run it with `ReasoningBridge` from `@kuralle-syrinx/aisdk`.

## Documentation

- [How Syrinx works](https://syrinx.asyncdot.com/concepts/overview/)
- [Architecture](https://syrinx.asyncdot.com/reference/architecture/)
- [Packets](https://syrinx.asyncdot.com/reference/packets/)
- [Reasoners](https://syrinx.asyncdot.com/reference/reasoner/)
- [The talking–thinking model](https://syrinx.asyncdot.com/guides/talking-thinking/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/core)

## License

MIT
