# @kuralle-syrinx/browser-client

Connects a web page to a [Syrinx](https://github.com/kuralle/syrinx) voice agent. It captures the microphone, plays replies, stops playback when the caller interrupts, and reconnects after a network drop.

## Install

```bash
npm install @kuralle-syrinx/browser-client
```

## Use

Call this from a click handler. Browsers block audio until the user interacts with the page.

```ts
import {
  SyrinxBrowserClient,
  createAudioWorkletCapture,
  openMicrophone,
} from '@kuralle-syrinx/browser-client';

export async function startCall(url: string) {
  const context = new AudioContext();
  await context.resume();

  const client = new SyrinxBrowserClient({ url, audioContext: context });
  client.on((event) => {
    if (event.type !== 'message') return;
    if (event.message.type === 'stt_output') console.log('user:', event.message.transcript);
    if (event.message.type === 'agent_chunk') console.log('agent:', event.message.text);
  });
  client.connect();

  const stream = await openMicrophone({ audioMode: 'speech' });
  const capture = await createAudioWorkletCapture({
    context,
    stream,
    targetSampleRateHz: 16000,
    onFrame: (frame) => {
      if (client.connected) client.sendAudioPcm(frame, 16000);
    },
    onError: (error) => console.error(error),
  });

  return () => {
    capture.stop();
    for (const track of stream.getTracks()) track.stop();
    client.close();
  };
}
```

The page needs HTTPS, or `localhost`, to use the microphone.

## Options

| Option | Default | Meaning |
|---|---|---|
| `url` | Required | The agent's `ws://` or `wss://` address |
| `audioContext` | None | Needed to play replies |
| `audioMode` | `speech` | `music` skips speech processing |
| `transport` | WebSocket | A `WebRtcClientTransport` for WebRTC |
| `reconnect` | On | Retry settings, or `false` |
| `jitterBuffer` | On | `{ targetBufferMs }` |
| `background` | None | Room sound, and typing while the caller waits. See [Background sound](https://syrinx.kuralle.com/guides/background-sound/) |
| `bargeIn` | On | Turns the reply down while the caller makes a sound. Settings, or `false` |

## Subpaths

These have no DOM dependency, so they also run in tests.

| Path | Contents |
|---|---|
| `./record` | `buildSessionRecord`: turns messages into a list of turns |
| `./agent-state` | `deriveAgentState`: idle, listening, thinking, speaking |
| `./turn-timeline` | `buildTurnTimeline`: where the time went in a turn |
| `./session-metrics` | `buildSessionMetrics`: median and 95th percentile latency |
| `./turn-recorder` | `TurnAudioRecorder`: recent turns as WAV files |

Ignore message types that you do not recognise. Later versions can add more.

## Documentation

- [Browser client](https://syrinx.kuralle.com/reference/browser-client/)
- [WebRTC transport](https://syrinx.kuralle.com/guides/webrtc-transport/)
- [Quickstart](https://syrinx.kuralle.com/getting-started/quickstart/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/browser-client)

## License

MIT
