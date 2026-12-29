---
title: Failover and resilience
description: Keep a live call running when a provider fails, end it politely when it cannot continue, and switch to a backup with failover pools.
---

A provider can drop a connection, stop answering or go silent during a call. Syrinx has two layers for this:

- The session restarts a provider that fails. If that does not help, it says goodbye and ends the call. You do not set anything up.
- A failover pool switches to a backup provider. You list the backups.

## What the session does on its own

| Problem | What happens |
|---|---|
| Speech-to-text or text-to-speech fails with a temporary error, such as a dropped connection | The session restarts the plugin and keeps trying for about 5 seconds |
| The caller's words or the agent's reply were lost | The agent says `errorFallbackText` |
| Text-to-speech ends a reply without any sound, or sends none in 5 seconds | The session treats it as a failure and restarts the plugin |
| The caller stops the agent with a sound, but no words arrive in 3 seconds | The agent says `repeatRequestText` |
| Words stop the agent, but the turn never ends. This happens in noise, when the recogniser takes a guess back | After 5 seconds without new words, Syrinx asks the recogniser to finish. If no turn comes in 1 second, the agent says `repeatRequestText` |
| Two long pieces of speech in a row bring no words | The session restarts speech-to-text |
| A provider cannot be restarted, or fails again before it works once | The agent says `errorGoodbyeText` and the call ends |
| The model fails three times and completes no reply in between | The agent says `errorGoodbyeText` and the call ends |

A wrong key or an exhausted quota is a permanent error. The session does not restart the plugin, because a restart cannot help.

On a phone call, set `rescue` so that the carrier speaks to the caller or connects them to a person when the agent cannot. See [Rescue a call](/telephony/codecs-dtmf-transfer/#rescue-a-call-when-the-agent-cannot-speak).

### Change the sentences

The defaults are in English. Translate them if your agent speaks another language:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';

export const session = new VoiceAgentSession({
  plugins: { stt: {}, bridge: {}, tts: {} },
  errorFallbackText: 'Lo siento, tengo un problema. ¿Puede repetirlo?',
  repeatRequestText: 'Perdone, no le he oído. ¿Puede repetirlo?',
  errorGoodbyeText: 'Lo siento, algo ha fallado por nuestra parte.',
  transferFailedText: 'No he podido pasarle. ¿Le ayudo con otra cosa?',
});
```

| Option | Default |
|---|---|
| `errorFallbackText` | `Sorry, I'm having trouble right now. Could you try again?` |
| `repeatRequestText` | `Sorry, I didn't catch that. Could you say it again?` |
| `errorGoodbyeText` | `I'm sorry, something went wrong on our side.` |
| `transferFailedText` | `Sorry, I couldn't connect you. Is there anything else I can help with?` |
| `ttsFirstAudioMs` | `5000`. How long to wait for sound after the whole reply was sent. `0` turns the check off |

On Cloudflare Workers, pass the four sentences to `withVoice`.

### Find calls that failed

The `closed` event says why the call ended. `failed` is `true` when a fault ended it:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function countFailedCalls(session: VoiceAgentSession, count: (reason: string) => void): void {
  session.on('closed', ({ reason, failed }) => {
    if (failed) count(reason);
  });
}
```

## Choose a failover pool

`@kuralle-syrinx/core` has three failover pools. Each pool is a `VoicePlugin` that holds several providers. When the active one fails, the pool starts the next and replays the unfinished work.

| Pool | Slot | Protects | What it replays |
|---|---|---|---|
| `SttFailoverPool` | `stt` | Speech-to-text | Recent audio of the current turn |
| `TtsFailoverPool` | `tts` | Text-to-speech | Text whose audio did not arrive |
| `DuplexFailoverPool` | `realtime` or `bridge` | A realtime model | Recent caller audio |

A pool switches as soon as the active provider reports an error. The caller usually does not notice, because the unfinished work goes to the backup. The session restarts the pool only when every candidate is down.

## Add failover to STT and TTS

```bash
npm install @kuralle-syrinx/core @kuralle-syrinx/deepgram @kuralle-syrinx/elevenlabs \
  @kuralle-syrinx/cartesia
```

List candidates in order of preference. Each needs a unique `id`, a `provider`, a `model` and a function that creates the plugin.

```ts
import {
  ProviderCircuitBreaker,
  SttFailoverPool,
  TtsFailoverPool,
  VoiceAgentSession,
} from '@kuralle-syrinx/core';
import { DeepgramSTTPlugin } from '@kuralle-syrinx/deepgram';
import { ElevenLabsSTTPlugin, ElevenLabsTTSPlugin } from '@kuralle-syrinx/elevenlabs';
import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';

const breaker = new ProviderCircuitBreaker({ failureThreshold: 2, cooldownMs: 30_000 });

export function createSession(): VoiceAgentSession {
  const session = new VoiceAgentSession({
    plugins: { stt: { sample_rate: 16000 }, bridge: {}, tts: { sample_rate: 16000 } },
    endpointingOwner: 'provider_stt',
  });

  session.registerPlugin('stt', new SttFailoverPool({
    breaker,
    candidates: [
      {
        id: 'deepgram',
        provider: 'deepgram',
        model: 'nova-3',
        createPlugin: () => new DeepgramSTTPlugin(),
        config: { api_key: process.env.DEEPGRAM_API_KEY },
      },
      {
        id: 'elevenlabs',
        provider: 'elevenlabs',
        model: 'scribe_v2_realtime',
        createPlugin: () => new ElevenLabsSTTPlugin(),
        config: { api_key: process.env.ELEVENLABS_API_KEY },
      },
    ],
  }));

  session.registerPlugin('tts', new TtsFailoverPool({
    breaker,
    firstByteTimeoutMs: 2000,
    candidates: [
      {
        id: 'cartesia',
        provider: 'cartesia',
        model: 'sonic-3',
        createPlugin: () => new CartesiaTTSPlugin(),
        config: { api_key: process.env.CARTESIA_API_KEY },
      },
      {
        id: 'elevenlabs',
        provider: 'elevenlabs',
        model: 'eleven_flash_v2_5',
        createPlugin: () => new ElevenLabsTTSPlugin(),
        config: { api_key: process.env.ELEVENLABS_API_KEY },
      },
    ],
  }));

  return session;
}
```

A candidate's `config` is merged over the slot's configuration. Put shared keys in the slot and provider keys in the candidate. Add your `bridge` plugin as usual.

On Cloudflare Workers, pass a socket factory: `createPlugin: () => new DeepgramSTTPlugin(createWorkersSocket)`.

## Pool options

| Option | Pools | Default | Meaning |
|---|---|---|---|
| `candidates` | All | Required | Providers in order of preference |
| `breaker` | All | A new breaker | Share one breaker so sessions learn from each other |
| `replayBufferFrames` | STT, duplex | `150` | Audio frames kept for replay |
| `firstByteTimeoutMs` | TTS | `3000` after the whole reply was sent | Fail over when no audio arrives in this time. If you set it, the time starts at the first text. `0` turns it off |
| `scheduler` | All | Timers | Timer source, for tests |

## How the circuit breaker decides

`ProviderCircuitBreaker` keeps a failing provider out of rotation. It tracks each combination of `provider`, `model` and optional `region`.

| State | Meaning |
|---|---|
| `closed` | Healthy. The provider can be used |
| `open` | Failing. The provider is skipped until `cooldownMs` passes |
| `half_open` | The cooldown ended. One attempt decides the next state |

The breaker opens after `failureThreshold` failures in a row. An authentication error or an exhausted quota opens it at once, because a retry cannot help. An invalid-input error never causes failover, because the next provider would reject the same input.

Create the breaker once per process, as in the example. A breaker inside the session forgets everything when the call ends.

## Watch for failovers

Pools publish `metric.conversation` packets on `session.bus`:

| Metric | Value |
|---|---|
| `failover.stt.switched`, `failover.tts.switched`, `failover.duplex.switched` | `old->new` candidate IDs |
| `failover.stt.replay_truncated_frames` | Frames too old to replay |
| `failover.stt.overlap_trimmed` | Repeated words removed after a replay |

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function logFailovers(session: VoiceAgentSession): void {
  session.bus.on('metric.conversation', ({ name, value }) => {
    if (name.startsWith('failover.')) console.warn(name, value);
  });
}
```

A text-to-speech provider that ends a reply without any sound also counts as failed. The backup then speaks that reply.

Alert on `switched`. A call that recovers still means a provider failed.

## Hedge a slow reasoner

Pools do not cover the LLM. Use `HedgedReasoner` to start a backup when the primary has not answered in time:

```ts
import { HedgedReasoner, type Reasoner } from '@kuralle-syrinx/core';

export const withBackup = (primary: Reasoner, backup: Reasoner): Reasoner =>
  new HedgedReasoner({ primary, backup, hedgeAfterMs: 600 });
```

The first to produce output wins, and the other is cancelled. You pay for both calls when the backup starts.

If the agent has tools that change something, such as a booking, do not hedge the reasoner, because both may run the tool. Hedge only the model: `hedgeModel` from [`@kuralle-syrinx/aisdk`](https://www.npmjs.com/package/@kuralle-syrinx/aisdk) repeats the model request and the tools run once.

## Test failover without providers

`runMediaPlaneEvaluation` replays a scripted call on a virtual clock. It adds packet loss and jitter, breaks a provider mid-turn and interrupts the agent. It needs no keys and no network.

```ts
import { runMediaPlaneEvaluation } from '@kuralle-syrinx/core';

const report = await runMediaPlaneEvaluation({
  lossRate: 0.05,
  burstLossProbability: 0.3,
  minJitterMs: 5,
  maxJitterMs: 60,
  seed: 42,
});

console.log(report.failoverRecoveredTurns, report.framesDropped, report.simulatedV2vMs);
```

The same seed always gives the same report. `simulatedV2vMs` is time on the virtual clock, not a measurement of real latency. See [Testing an agent](/reference/testing/) for every field.

## Related pages

- [Observability](/reference/observability/)
- [Providers](/providers/overview/)
