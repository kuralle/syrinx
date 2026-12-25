# @kuralle-syrinx/test

Scripted plugins for testing [Syrinx](https://github.com/kuralle/syrinx) voice pipelines without providers, keys or a network.

They prove that your wiring works. They cannot show whether the agent understands people, because you write the transcript yourself.

## Install

```bash
npm install --save-dev @kuralle-syrinx/test @kuralle-syrinx/core
```

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { FakeBridge, FakeSTT, FakeTTS } from '@kuralle-syrinx/test';

const stt = new FakeSTT();
const session = new VoiceAgentSession({
  plugins: {
    stt: {
      scriptedEvents: [
        { kind: 'final', text: 'When is the deadline?', confidence: 0.95, ts: Date.now() },
      ],
    },
    bridge: {
      scriptedEvents: [{ kind: 'text', delta: 'It is March 1.' }, { kind: 'done' }],
    },
    tts: { scriptedAudioBatches: [] },
  },
});
session.registerPlugin('stt', stt);
session.registerPlugin('bridge', new FakeBridge());
session.registerPlugin('tts', new FakeTTS());

const reply = new Promise<string>((resolve) => {
  session.on('agent_text_delta', ({ delta }) => resolve(delta));
});
await session.start();
await stt.emitScripted('turn-1');
console.log(await reply);
await session.close();
```

This prints `It is March 1.` In a plain script, end with `process.exit(0)`, because a timer can keep Node.js running after `close()`.

## Plugins

| Class | Script key | Behaviour |
|---|---|---|
| `FakeSTT` | `scriptedEvents` | Emits transcripts when you call `emitScripted(contextId)` |
| `FakeBridge` | `scriptedEvents` | Replies when a turn ends |
| `FakeTTS` | `scriptedAudioBatches` | Emits audio when it receives text |
| `FakeVAD` | `scriptedSpeechProbabilities` | Emits speech events when you call `processFrame(contextId)` |

`FakeBridge` events can be `text`, `tool_call`, `tool_result` or `done`.

To test one plugin alone, use `pushPacket` and `collectPackets` from `@kuralle-syrinx/core/testing`.

## Documentation

- [Testing an agent](https://syrinx.asyncdot.com/reference/testing/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/test)

## License

MIT
