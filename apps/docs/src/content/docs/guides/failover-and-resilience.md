---
title: Failover and resilience
description: Keep a live call running when a provider fails, with SttFailoverPool, TtsFailoverPool, DuplexFailoverPool and ProviderCircuitBreaker.
---

`@kuralle-syrinx/core` has three failover pools. Each pool is a `VoicePlugin` that holds several providers. When the active one fails, the pool starts the next and replays the unfinished work.

| Pool | Slot | Protects | What it replays |
|---|---|---|---|
| `SttFailoverPool` | `stt` | Speech-to-text | Recent audio of the current turn |
| `TtsFailoverPool` | `tts` | Text-to-speech | Text whose audio did not arrive |
| `DuplexFailoverPool` | `realtime` or `bridge` | A realtime model | Recent caller audio |

Reconnecting is separate. Each provider plugin already reconnects its own socket. A pool acts when the plugin reports an error it cannot fix.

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
| `firstByteTimeoutMs` | TTS | Off | Fail over when no audio arrives in this time |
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

Alert on `switched`. A call that recovers still means a provider failed.

## Hedge a slow reasoner

Pools do not cover the LLM. Use `HedgedReasoner` to start a backup when the primary has not answered in time:

```ts
import { HedgedReasoner, type Reasoner } from '@kuralle-syrinx/core';

export const withBackup = (primary: Reasoner, backup: Reasoner): Reasoner =>
  new HedgedReasoner({ primary, backup, hedgeAfterMs: 600 });
```

The first to produce output wins, and the other is cancelled. You pay for both calls when the backup starts.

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
