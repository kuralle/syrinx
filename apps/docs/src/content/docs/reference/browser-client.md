---
title: Browser client
description: Reference for @kuralle-syrinx/browser-client - microphone capture, playback, reconnection, messages and session views.
---

`@kuralle-syrinx/browser-client` connects a web page to a Syrinx agent. It captures the microphone, plays replies and reconnects after a network drop.

```bash
npm install @kuralle-syrinx/browser-client
```

## Connect and talk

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

The page needs HTTPS, or `localhost`, to use the microphone. Capture runs in an `AudioWorklet`, away from the main thread.

## Client options

| Option | Default | Meaning |
|---|---|---|
| `url` | Required | The agent's `ws://` or `wss://` address |
| `audioContext` | None | Needed to play replies |
| `audioMode` | `speech` | `music` skips speech processing |
| `transport` | WebSocket | A `WebRtcClientTransport` for WebRTC |
| `reconnect` | On | Retry settings, or `false` |
| `keepaliveIntervalMs` | `10000` | Ping interval, or `false` |
| `jitterBuffer` | On | `{ targetBufferMs }` |
| `background` | None | Room sound, and typing while the caller waits. See [Background sound](/guides/background-sound/) |
| `bargeIn` | On | Turns the reply down while the caller makes a sound. Settings, or `false` |

`reconnect` accepts `maxAttempts` (10), `baseDelayMs` (1000), `maxDelayMs` (30000), `minStableMs` (5000) and `maxQuickFailures` (3).

`bargeIn` accepts `minSpeechMs` (120), `thresholdFactor` (3) and `minRms` (0.015). When a sound at the microphone is that long and that much louder than the room, the page turns the reply down for 1.2 seconds. It does not wait for the server. Only the server stops the reply, because a loud sound is not always speech. If it does not, the volume comes back.

## Methods

| Member | Effect |
|---|---|
| `connect()` | Opens the connection. Wait for the `open` event |
| `close()` | Closes it and stops reconnecting |
| `on(listener)` | Listens for events. Returns a function that unsubscribes |
| `sendAudioPcm(audio, sampleRateHz)` | Sends microphone audio |
| `sendText(text)` | Sends a typed message |
| `sendJson(value)` | Sends a custom message |
| `connected` | Whether the connection is open |
| `sessionId` | The session ID, once known |

## Events

Each event has a `type`: `open`, `close`, `error`, `message`, `audio`, `reconnecting`, `reconnected` or `resumed`.

When the agent ends the call, the server closes with code `1000`. The client then emits `close` and does not reconnect.

After a short drop the client reconnects and the server resumes the same session. `resumed` confirms it.

## Messages

A `message` event carries one of these in `event.message`:

| `type` | Meaning |
|---|---|
| `ready` | The session started. Includes audio settings |
| `speech_started`, `speech_ended` | The caller started or stopped speaking |
| `stt_chunk`, `stt_output` | Partial and final transcripts |
| `turn_change`, `turn_complete` | Turn boundaries |
| `agent_chunk`, `agent_end` | Reply text |
| `agent_tool_call`, `agent_tool_result` | Tool use |
| `tool_call_started`, `tool_call_delayed`, `tool_call_complete`, `tool_call_failed` | Tool progress |
| `client_message` | Custom data from the reasoner |
| `agent_interrupted`, `audio_clear` | The reply was cut off |
| `tts_chunk`, `tts_end` | Reply audio |
| `metrics` | Timings for the turn |
| `error` | Something failed |

Ignore types that you do not recognise. A Worker can send others, such as `cf_agent_identity`, and later versions can add more.

## Build a user interface from messages

Four subpaths turn messages into state. They have no dependency on the DOM, so they also run in tests.

| Import path | Main exports |
|---|---|
| `@kuralle-syrinx/browser-client/record` | `buildSessionRecord` |
| `@kuralle-syrinx/browser-client/agent-state` | `deriveAgentState`, `isStalled` |
| `@kuralle-syrinx/browser-client/turn-timeline` | `buildTurnTimeline` |
| `@kuralle-syrinx/browser-client/session-metrics` | `buildSessionMetrics` |

```ts
import type { SyrinxStudioMessage } from '@kuralle-syrinx/browser-client';
import { deriveAgentState } from '@kuralle-syrinx/browser-client/agent-state';
import { buildSessionRecord } from '@kuralle-syrinx/browser-client/record';
import { buildSessionMetrics } from '@kuralle-syrinx/browser-client/session-metrics';

export function summarise(messages: { message: SyrinxStudioMessage; atMs: number }[]) {
  const record = buildSessionRecord(messages);
  return {
    state: deriveAgentState(messages).state,
    turns: record.turns.length,
    stages: buildSessionMetrics(record.turns).stages,
  };
}
```

`deriveAgentState` returns `idle`, `listening`, `endpointing`, `thinking`, `speaking` or `interrupted`.

A session record keeps the last 50 turns and 500 events for each turn. `droppedTurns` and `droppedEvents` count what was removed.

A turn that took less than 700 ms is flagged `suspiciouslyFast`. Such a turn often means that the agent answered before the caller finished.

## Save a turn as audio

`TurnAudioRecorder` from `@kuralle-syrinx/browser-client/turn-recorder` keeps the caller's recent turns in memory. By default it keeps 10 turns, up to 60 seconds each. `encodeWav` turns samples into a WAV file.

## Related pages

- [WebRTC transport](/guides/webrtc-transport/)
- [Quickstart](/getting-started/quickstart/)
- [Observability](/reference/observability/)
