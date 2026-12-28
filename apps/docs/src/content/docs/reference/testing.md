---
title: Testing an agent
description: Test a Syrinx voice agent with scripted plugins, the media evaluation harness, recorded turns and live providers.
---

Test at five levels. Start with the cheapest that can catch the fault.

| Level | Needs keys | Catches |
|---|---|---|
| Packet tests | No | Faults in your own plugins and handlers |
| Calls in tones | No | Words lost, cut or mixed up on the way, and a server that is too slow |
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

This prints `It is March 1.`

## Run whole calls for free with tones

`@kuralle-syrinx/core/testing` has a stand-in for speech recognition and speech synthesis that needs no provider. `ToneTts` turns text into tones, about as fast as a person speaks. `ToneStt` turns the tones back into text. The tones travel as real audio, through the same resampling, phone encoding and frames as a voice.

Every word carries a checksum. A damaged word is not heard at all, and is not reported as a different word. So if the words come out right, the audio survived the trip.

| Export | Use |
|---|---|
| `ToneStt` | Speech recognition plugin. It also ends the turn after 300 ms of silence. Change that with `endpointing` |
| `ToneTts` | Speech synthesis plugin. It sends 16 kHz audio. Change that with `sample_rate` |
| `speakTones(text, sampleRateHz)` | The audio of a caller who says `text` |
| `ToneListener` | Hears tones. `push(pcm)` returns the words that this piece of audio completed |

This example asks a question in tones and listens to the answer:

```ts
import { Route, VoiceAgentSession, type Reasoner } from '@kuralle-syrinx/core';
import { pcm16BytesToSamples, pcm16SamplesToBytes } from '@kuralle-syrinx/core/audio';
import { ToneListener, ToneStt, ToneTts, speakTones } from '@kuralle-syrinx/core/testing';
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';

const agent: Reasoner = {
  async *stream({ userText }) {
    const text = `You asked: ${userText}`;
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: 'stop', text };
  },
};

const session = new VoiceAgentSession({ plugins: {}, endpointingOwner: 'provider_stt' });
session.registerPlugin('stt', new ToneStt());
session.registerPlugin('bridge', new ReasoningBridge(agent));
session.registerPlugin('tts', new ToneTts());

const listener = new ToneListener(16_000);
let heard = '';
session.bus.on('tts.audio', ({ audio }) => {
  heard += listener.push(pcm16BytesToSamples(audio));
});
const answered = new Promise<void>((resolve) => {
  session.bus.on('tts.end', () => resolve());
});

await session.start();

const question = speakTones('When is the deadline?', 16_000);
const callerAudio = new Int16Array(question.length + 8_000);
callerAudio.set(question);
for (let start = 0; start < callerAudio.length; start += 320) {
  session.bus.push(Route.Media, {
    kind: 'user.audio_received',
    contextId: 'turn-1',
    timestampMs: Date.now(),
    audio: pcm16SamplesToBytes(callerAudio.slice(start, start + 320)),
  });
}

await answered;
console.log(heard);
await session.close();
```

This prints `You asked: When is the deadline?`

Replace `agent` with your own reasoner to test your agent. To test a phone call, give the same session to `createTwilioMediaStreamServer` and send `speakTones(text, 8000)` as μ-law frames over a WebSocket.

## Find out how many calls one server carries

The load test is in the Syrinx repository. It starts the Twilio host in one process and the callers in another. Each caller asks its own questions in real time and checks that the answer has its own words.

```bash
pnpm dlx tsx scripts/load-test.ts
pnpm dlx tsx scripts/load-test.ts --calls 1,10,25,50 --seconds 20
```

| Option | Default | Meaning |
|---|---|---|
| `--calls` | `1,10,25,50` | How many calls to run at once, one number after the other |
| `--seconds` | `12` | How long callers keep asking for each number |
| `--no-models` | Off | Leave out Silero VAD and the turn model |

For each number it prints the correct answers, the reply delay, late audio, server CPU as a share of one core, memory and event loop delay. It stops at the first number that breaks a limit and says which limit broke. The limits are at the top of the script.

## What tones do not test

- **Recognition quality.** Tones say nothing about accents, names, noise in real speech or a provider's mistakes.
- **Turn-taking.** Silero VAD does not take tones for speech, so `ToneStt` ends the turn after a fixed silence. The load test runs Silero VAD and the turn model only for their cost.
- **Provider connections.** A real call also holds connections to speech and model providers. The load test leaves out that work.
- **Compressed audio.** Tones survive G.711 phone audio. Opus and other speech codecs are not tested.
- **Concealed packet loss.** One lost 20 ms frame loses the word it was in. A person would still understand it.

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
