---
title: Voice isolation
description: Keep the caller's voice and remove a TV, other people and noise before the agent hears them.
---

A TV or a colleague in the caller's room is speech too. Speech-to-text writes it down, voice detection takes it for the caller, and the turn does not end. In our live test with a TV in the room, most calls got no answer at all.

`VoiceIsolation` removes these voices before anything else in the session hears the audio. It runs inside your process, on Node.js and on Cloudflare Workers.

## Add it to a session

```bash
npm install @kuralle-syrinx/voice-isolation
```

Create one for each call:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { VoiceIsolation } from '@kuralle-syrinx/voice-isolation';

export const createSession = () =>
  new VoiceAgentSession({
    plugins: { stt: {}, vad: {}, eos: {}, bridge: {}, tts: {} },
    inboundProcessors: [new VoiceIsolation()],
  });
```

## Add it on Cloudflare Workers

`withVoice` calls `inboundProcessors` once for each call:

```ts
import { withVoice, type WithVoiceOptions } from '@kuralle-syrinx/cf-agents';
import { VoiceIsolation } from '@kuralle-syrinx/voice-isolation';
import { Agent } from 'agents';

export const createVoiceAgent = (options: WithVoiceOptions<Cloudflare.Env>) =>
  withVoice(Agent, { ...options, inboundProcessors: () => [new VoiceIsolation()] });
```

## What it changes

We tested 24 recordings of real speech over a simulated phone line, 28 minutes in total, with Deepgram Nova-3:

| | Without | With |
|---|---|---|
| Wrong, missing or added words | 31.6% | 10.1% |
| Background words written down, per minute | 90 | 0 |
| Caller's words missing | 0.7% | 3.0% |
| Wrong, missing or added words, no voices in the background | 2.9% | 3.5% |

The model's authors tuned it on recordings from the same collection, so expect somewhat less on your calls.

## What it costs

- The caller's audio arrives 44 ms later.
- With `TurnDetectorPlugin`, the end of a turn was found 50 ms later on average, in 100 recorded turns.
- On Node.js it uses about 17% of one CPU core for each call, measured on an Apple M1 Pro. All calls in a process share one thread, so one process carries about five such calls. Run more processes to carry more.
- On Cloudflare Workers it uses about a fifth of a CPU core while someone speaks on a phone call, and almost nothing while the line is quiet.

## Know the limits

- It keeps the nearest voice so far. Until the caller has spoken, a TV in the room passes.
- A second person who speaks into the same phone also passes.
- Session recordings contain the cleaned audio.
- It turns off [G.711 passthrough](/telephony/codecs-dtmf-transfer/) for the caller's audio.

- It does not remove the agent's own voice. See below.

## Callers without headphones

The agent's voice can come out of the caller's speakers and back into the microphone. The agent then interrupts itself and answers its own words. Browsers remove most of this echo, but need a few seconds of speech to learn the room.

`echoSuppression` compares what the microphone hears with the audio that the session sent, and removes the parts that match:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';

export const session = new VoiceAgentSession({ plugins: {}, echoSuppression: true });
```

`withVoice` turns it on for browser calls. With `VoiceAgentSession`, turn it on for callers who may use speakers.

- A caller who speaks over the agent is heard from their first sound, up to about 0.8 seconds later.
- When the agent has spoken for two seconds and no echo came back, as with headphones, the caller's audio passes without this delay.
- It needs the playback reports that the browser client sends.

## When to leave voice isolation out

Leave it out for callers in quiet places. There it cannot help, and it can cost a word now and then.
