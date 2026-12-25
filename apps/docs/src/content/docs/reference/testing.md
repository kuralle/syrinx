---
title: Testing an agent
description: Test a Syrinx voice agent with scripted plugins, the media evaluation harness, recorded turns and live providers.
---

Test at four levels. Start with the cheapest that can catch the fault.

| Level | Needs keys | Catches |
|---|---|---|
| Packet tests | No | Faults in your own plugins and handlers |
| Media evaluation | No | Faults caused by packet loss, jitter and provider failure |
| Recorded turns | Yes | Wrong transcripts, tool calls and replies |
| Live calls | Yes | Echo, timing and how it feels |

## Test a plugin with packets

`@kuralle-syrinx/core/testing` has two helpers. `pushPacket` sends a packet and `collectPackets` gathers what comes out.

```ts
import { PipelineBusImpl } from '@kuralle-syrinx/core';
import { collectPackets, pushPacket } from '@kuralle-syrinx/core/testing';

const bus = new PipelineBusImpl();
const results = collectPackets(bus, 'stt.result');

const running = bus.start();
pushPacket(bus, 'stt.result', 'turn-1', { text: 'hello', confidence: 0.98 });
await new Promise((resolve) => setTimeout(resolve, 10));
bus.stop();
await running;

console.log(results[0]?.text);
```

This prints `hello`.

## Run a whole turn with scripted plugins

`@kuralle-syrinx/test` has `FakeSTT`, `FakeBridge`, `FakeTTS` and `FakeVAD`. You write the script, so a passing test proves your wiring. It does not prove that the agent understands people.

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

## Test the media path

`runMediaPlaneEvaluation` runs a scripted call on a virtual clock. It adds network faults, splits a sentence with a pause, interrupts the agent and breaks a provider.

```ts
import { runMediaPlaneEvaluation } from '@kuralle-syrinx/core';

const report = await runMediaPlaneEvaluation({
  lossRate: 0.05,
  burstLossProbability: 0.3,
  minJitterMs: 5,
  maxJitterMs: 60,
  seed: 42,
});

if (!report.turnCompletionHeldAndMerged) throw new Error('The split sentence was answered twice');
if (report.failoverRecoveredTurns < 2) throw new Error('Failover lost a turn');
```

| Field | Meaning |
|---|---|
| `framesDelivered`, `framesDropped`, `framesReordered` | What the simulated network did |
| `maxJitterMs` | Largest delay applied |
| `monotonicSequenceValid` | Audio was played in order |
| `turnCompletionHeldAndMerged` | A sentence split by a pause became one turn |
| `bargeInHeardText` | Words the caller heard before interrupting |
| `bargeInHeardPrefixPrecision` | How exact that is |
| `bargeInPlayedOutMs` | Audio played before the interruption |
| `failoverRecoveredTurns` | Turns saved by failover |
| `simulatedV2vMs` | Voice-to-voice time on the virtual clock |
| `transcripts` | What was recognised |
| `providerErrors` | Errors that reached the session |

The same `seed` gives the same report, so you can run it in CI. `simulatedV2vMs` does not predict real latency.

## Test real speech with the CLI

The `syrinx` command sends a WAV file through your agent and prints the result. `--agent` takes a file and the name of the function that creates your session:

```bash
npx @kuralle-syrinx/cli turn --in fixtures/deadline.wav --agent ./agent.ts#createAgent --json
```

| Exit code | Meaning |
|---|---|
| `0` | Success |
| `1` | Internal error |
| `2` | Wrong usage |
| `3` | Missing configuration |
| `4` | Provider failure |
| `5` | An assertion failed |

Use real recordings with pauses, accents and noise. Clean synthetic speech hides end-of-turn mistakes.

## What to check in a live call

1. Speak a normal question. The reply must match it.
2. Pause in the middle of a sentence. The agent must wait.
3. Interrupt a long reply. The agent must stop quickly.
4. Ask what it just said. It must not claim words that you did not hear.
5. Stay silent. The agent must not answer itself.

Repeat each check several times. Turn-taking faults are often intermittent.

## Related pages

- [Observability](/reference/observability/)
- [Recording a call](/reference/recording/)
- [Run it locally](/getting-started/run-it-locally/)
