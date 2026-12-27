---
title: Background sound
description: Make a call sound like it comes from a real office, with room sound for the whole call and typing while the agent thinks.
---

A line that goes completely silent between replies sounds like a machine. Syrinx can play a quiet room for the whole call, and typing while the agent prepares its reply.

## Phone calls

Pass `officeBackground()` to a Twilio, Telnyx or SmartPBX host:

```ts
import { officeBackground } from '@kuralle-syrinx/core/office-sounds';
import { createTwilioMediaStreamServer } from '@kuralle-syrinx/server-websocket';
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export const serve = (createSession: () => VoiceAgentSession) =>
  createTwilioMediaStreamServer({ createSession, backgroundAudio: officeBackground() });
```

`withVoice` on Cloudflare Workers takes the same `backgroundAudio` option for `twilio` and `telnyx`.

- The room never stops, also after the caller interrupts.
- It becomes 4 dB quieter while the agent speaks, and comes back slowly.
- Its level follows the loudness of the agent's voice.
- Typing starts 250 ms after the caller finishes, and stops when the agent speaks. It also plays while a tool runs.
- The agent's voice gets a light echo of the same room.

The import adds about 330 KB to your bundle. Projects that do not import it pay nothing. The recordings are in the public domain (CC0).

## Browser calls

Play the room in the browser, so it does not depend on audio from the server:

```ts
import { SyrinxBrowserClient } from '@kuralle-syrinx/browser-client';
import { officeBackground } from '@kuralle-syrinx/core/office-sounds';

export const connect = (url: string, audioContext: AudioContext) => {
  const client = new SyrinxBrowserClient({ url, audioContext, background: officeBackground() });
  client.connect();
  return client;
};
```

Do not also set `backgroundAudio` on the server, or the caller hears two rooms. The browser client does not add the echo to the voice. To add it, set `backgroundAudio: { voiceRoom: 0.1 }` on the server.

## Use your own sounds

| Option | Default | Meaning |
|---|---|---|
| `ambient` | None | Sound that loops for the whole call |
| `thinking` | None | Sound that loops while the caller waits for a reply |
| `duckWhileSpeaking` | `0.63` | Level of both sounds while the agent speaks |
| `followVoiceLevel` | `false` | Raise or lower both sounds with the agent's voice. Set `gain` for a voice with an RMS level of 2000 |
| `voiceRoom` | None | Strength of the echo on the agent's voice. Server only |
| `fadeMs` | `250` | Fade in and out. Server only |
| `cues` | None | Short sounds such as "mm-hmm", by name. Server only |

Each sound is `{ pcm, sampleRateHz, gain }`, with 16-bit mono samples. On the server, the end of a loop is blended into its start. In the browser, use a recording that already loops cleanly.

Use a room where no words can be made out. Speech recognition can pick up clear speech from the caller's loudspeaker.
