---
title: Sub-second cascaded voice on Cloudflare Workers
description: How a Syrinx 6.0.1 cascade went from 1,316 ms to under 500 ms median server time to first audio, with measurements, code and a step-by-step procedure.
---

You can run a cascaded voice agent on Cloudflare Workers with a median server time to first audio under 500 ms. You do not need a native speech-to-speech model to get there.

We measured this on 2026-12-25 with Syrinx 6.0.1, live providers and a Durable Object placed in US-East. The biggest win was not audio code. It was removing two network hops and one hidden model setting.

This post explains where the time went, what helped, what did not, and how to repeat the work on your own agent.

## What shipped in 6.1.0

Syrinx 6.1.0 turns the lessons from this post into package features. The measurements in this post are still from 6.0.1. We have not repeated them on 6.1.0.

**AI SDK 7.** `@kuralle-syrinx/aisdk` now uses `ai` 7, and works with `@ai-sdk/openai` 4. We captured the request that `@ai-sdk/openai` 4.0.144 builds for `gpt-6-luna`, without calling OpenAI:

| `providerOptions.openai` | `reasoning` in the request |
|---|---|
| `{ reasoningEffort: 'none' }` | `{ "effort": "none" }` |
| Not set | Not sent, so OpenAI uses its default |

You no longer need `forceReasoning: true`. You still need `reasoningEffort: 'none'`.

**Four guardrails.**

- **Errors are never silent.** A failed LLM call reaches the session's `error` event, the server log and the browser client.
- **`speculative: true` warns when it does nothing.** The session names the plugins that support it: Deepgram Flux and `TurnDetectorPlugin`.
- **Retrieval has its own number.** Reasoners can yield `stage-timing`, and the browser receives `retrievalMs`.
- **Long session IDs are safe.** `boundPromptCacheKey` keeps OpenAI's cache key within 64 characters.

**Two helpers in `@kuralle-syrinx/core`.** `createTalkerThinkerReasoner` is [Pattern 1](#pattern-1-one-reply-two-models), and `BackgroundThinker` is [Pattern 2](#pattern-2-the-thinker-works-across-turns). You no longer need to copy the code below. See [the talking–thinking model](/guides/talking-thinking/) for examples.

## The thesis: a cascade is slow because of what you put in it

A cascade runs three models in a row: speech-to-text (STT), a language model (LLM) and text-to-speech (TTS). Its reputation for slowness comes mostly from work placed in front of the first LLM token.

Time to first audio (TTFA) is the time from the end-of-turn signal to the first audio byte, measured on the server. It leaves out turn detection and the caller's network.

| Stage | What changed | Server TTFA, median (range) | Turns under 1,000 ms |
|---|---|---|---|
| Syrinx 6.0.0 | Starting point | 2,213 ms (1,658–4,043) | 0 of 9 |
| Syrinx 6.0.1 | Deepgram speaks after each sentence | 1,316 ms (1,093–2,261) | 0 of 9 |
| Control: 6.0.1 again, same hour as A, B and C | Nothing | 1,358 ms (1,006–3,137) | 0 of 9 |
| Spike A | Static facts, `gpt-6-luna`, effort `none` | 487 ms (435–1,621) | 8 of 9 |
| Spike B | Spike A with Cartesia Sonic-3 | 572 ms (520–1,638) | 7 of 9 |
| Spike C | Cascaded Talker and Thinker | 409 ms (303–1,433) | 8 of 9 |

Spikes A, B and C use the published 6.0.1 packages. You can reproduce them without patching Syrinx.

Read the Spike C row with care. Its first audio is a short lead-in, not the answer. The [Talker and Thinker section](#architecture-deep-dive-talker-and-thinker) gives the time to the answer.

## Dissect the 1,316 ms baseline

The baseline is the reference cascade Worker. It uses Deepgram Nova-3, a Kuralle agent with retrieval, `gpt-4.1-mini` and Deepgram Aura-2.

Syrinx reports these stages for every turn in the `turn_latency` message:

| Stage | Field | Median |
|---|---|---|
| Retrieval and LLM first token | `llmTtftMs` | 1,089 ms |
| Collecting enough text to speak | `textAggregationMs` | 46 ms |
| TTS first audio | `ttsTtfbMs` | 152 ms |
| Total | `ttfaMs` | 1,316 ms |

Retrieval and the LLM take 82.7% of the total. The stage medians do not add up exactly, because each median comes from a different turn.

The field name `llmTtftMs` hides a detail. It covers everything your reasoner does before its first token, including retrieval. We added timers inside the reasoner and split it over 18 baseline turns:

| Hop inside the reasoner | Median (range) |
|---|---|
| Embed the question with `text-embedding-3-small` | 206 ms (120–414) |
| Query Vectorize | 229 ms (134–469) |
| `gpt-4.1-mini` first token | 519 ms (393–1,566) |

These hops run in series. The caller waits about 435 ms before the LLM even receives the question.

The knowledge base behind them held four short documents. That content fits in a system prompt of about 200 tokens. For this agent, retrieval added delay and no benefit.

## The reasoning effort trap

GPT-6 Luna is a small, fast model, but it reasons before it answers. If you do not set an effort, [OpenAI uses `medium`](https://developers.openai.com/api/docs/models/gpt-6-luna). The live API confirmed this: its response reported `"effort": "medium"` when we sent nothing.

Reasoning tokens arrive before the first spoken word. The caller hears them as silence.

### The obvious code did not work on AI SDK 6

Syrinx 6.1.0 uses AI SDK 7, where the first example below works as written. This section explains what happened in our 6.0.1 tests.

This looks right, but it ran at `medium` with `ai` 6.0.191 and `@ai-sdk/openai` 3.0.67:

```ts
import { createOpenAI } from '@ai-sdk/openai';
import { fromStreamText } from '@kuralle-syrinx/aisdk';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

export const stillReasons = fromStreamText({
  model: openai('gpt-6-luna'),
  system: 'You are a concise phone assistant.',
  providerOptions: { openai: { reasoningEffort: 'none' } },
});
```

That SDK version does not recognise `gpt-6-luna` as a reasoning model. It drops the setting from the Responses API request and only returns a warning. On that version, add `forceReasoning: true` to send it:

```ts
import { createOpenAI } from '@ai-sdk/openai';
import { fromStreamText } from '@kuralle-syrinx/aisdk';

const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });

export const answersAtOnce = fromStreamText({
  model: openai('gpt-6-luna'),
  system: 'You are a concise phone assistant.',
  providerOptions: { openai: { reasoningEffort: 'none', forceReasoning: true } },
});
```

The request body now contains `"reasoning": { "effort": "none" }`. The Chat Completions model, `openai.chat('gpt-6-luna')`, sends `reasoning_effort` without the extra flag.

### What the setting is worth

We called the model from the US-East Durable Object, six times for each question and setting. Values are the median time to first token, with the range.

| Question | Effort `none` | Effort not set | Reasoning tokens when not set |
|---|---|---|---|
| Application deadline | 434 ms (376–544) | 490 ms (348–588) | 0 |
| Password reset | 471 ms (394–568) | 658 ms (400–2,155) | 0–27 |
| Add a course after the deadline | 506 ms (459–597) | 888 ms (724–1,336) | 35–60 |
| Total cost of the degree | 700 ms (595–838) | 1,060 ms (970–1,527) | 57–149 |

The model decides how much to think. Easy questions cost almost nothing extra. Harder ones cost about 360 to 380 ms at the median.

In the full pipeline, leaving the effort unset raised median TTFA from 500 ms to 654 ms. All 9 turns still finished under one second.

### What you give up

Effort `none` makes the model weaker at multi-step questions. We asked for the total degree cost, which needs a division, a multiplication and an addition. With `none`, 2 of 6 replies gave the correct $47,400. With the default, all 6 did.

Use `none` for replies that look up or restate facts. Send arithmetic and multi-step questions to a stronger model or a tool.

## Evidence and benchmarks

Each arm ran the same three recorded questions in three separate sessions, for 9 turns. The arms were interleaved within the same hour. Two sessions sent PCM audio and one sent Opus.

### Server time, by stage

All values are medians in milliseconds, with the range for TTFA.

| Arm | TTFA | LLM first token | Text aggregation | TTS first audio |
|---|---|---|---|---|
| 6.0.1 baseline | 1,358 (1,006–3,137) | 1,054 | 66 | 155 |
| A: Aura-2 | 487 (435–1,621) | 228 | 115 | 145 |
| B: Sonic-3 | 572 (520–1,638) | 259 | 118 | 174 |
| C: Talker and Thinker | 409 (303–1,433) | 321 | 0 | 88 |
| A with Deepgram Flux | 340 (139–1,451) | 89 | 115 | 147 |

`unattributedMs` was 0 on every turn, so no time is missing from this breakdown. With Flux, the first token often arrived before the turn ended, which lowers the LLM column.

The slowest turn in each arm was usually the first of a session. Several arms slowed down in the same wave, with 1.1 to 2.2 seconds to the first token. Plan for a slower first turn.

### What the caller experiences

Client voice-to-voice time runs from the last spoken audio sent to the first audio received. It includes turn detection and the network, so it is always larger than TTFA.

| Arm | Turn detected | Voice-to-voice, median (range) |
|---|---|---|
| 6.0.1 baseline | 1,043 ms | 2,434 ms (2,135–4,210) |
| A: Aura-2 | 1,062 ms | 1,640 ms (1,500–2,734) |
| B: Sonic-3 | 1,056 ms | 1,711 ms (1,519–2,767) |
| C: Talker and Thinker | 997 ms | 1,462 ms (1,354–2,440) |
| A with Deepgram Flux | 695 ms | 1,320 ms (998–2,273) |

The client was in Sri Lanka. Its round trip to the Durable Object was 252 ms (240–262). Both columns include that network time. A caller near US-East would see lower numbers.

After Spike A, turn detection is the largest part of the delay. More LLM tuning cannot fix it.

### Static facts or Vectorize

Static facts won because the knowledge base was tiny. A prompt with every fact removes the embedding call and the vector query.

Do not call this prompt caching. OpenAI caches prefixes of [1,024 tokens or more](https://developers.openai.com/api/docs/guides/prompt-caching) on current models. Our prompt had about 200 tokens, and the API reported 0 cached tokens.

Keep Vectorize when your content is too large for a prompt or changes often. Then hide the retrieval time with a Talker, as in Spike C.

### Deepgram Aura-2 or Cartesia Sonic-3

Cartesia Sonic-3 was not faster here. Its median first audio was 174 ms, against 145 ms for Deepgram Aura-2. With 9 turns per arm, treat that as a tie.

Choose between them on voice quality, price and features. Cartesia returns word timestamps, which tell Syrinx exactly what the caller heard before an interruption. Aura-2 does not.

We used the `sonic-3` alias. We did not test newer Cartesia models.

### Speculative generation

`speculative: true` starts the LLM before the turn is certain, then discards the draft if the caller continues. It needs an early end-of-turn signal.

Deepgram Nova-3 with `provider_stt` never sends that signal. In our Nova-3 arms, speculation started 0 drafts. The option was on and did nothing.

Deepgram Flux does send it, when you set `eager_eot_threshold`. The thresholds matter:

| Flux settings | Drafts started | Drafts used | Effect |
|---|---|---|---|
| `eot_threshold` 0.7, `eager_eot_threshold` 0.4 | 21 | 13 | Cut one long question into several turns in 2 of 3 sessions |
| `eot_threshold` 0.85, `eager_eot_threshold` 0.3 | 20 | 9 | No split turns, and a median head start of 159 ms |

Every discarded draft is a paid LLM call. The second row started 20 drafts to answer 9 turns. Test the thresholds on your own callers, because pauses differ by speaker.

### Eager clause flushing

Syrinx 6.0.1 already sends the first clause to TTS once it has 25 characters and ends at a comma, semicolon, colon or dash. After that it sends whole sentences.

We patched a test copy to flush at 10 characters and to flush every chunk. Median TTFA was 500 ms with the patch and 487 ms without it. We dropped the patch, and you do not need it.

## Architecture deep dive: Talker and Thinker

Some answers need slow work: retrieval, tools or a stronger model. A Talker and Thinker split keeps the caller company while that work runs.

- The **Talker** is a small, fast model. It greets, chats and says what it is checking.
- The **Thinker** is your slow, grounded agent. It has the facts and the tools.

### How native realtime models do it

Gemini Live and OpenAI Realtime use one speech-to-speech model as the Talker. `RealtimeBridge` in `@kuralle-syrinx/realtime` sends its tool calls to your `Reasoner`, which is the Thinker.

With Gemini Live, the model can keep speaking during a tool call. This bridge turns that on:

```ts
import { RealtimeBridge, type RealtimeAdapter } from '@kuralle-syrinx/realtime';
import type { Reasoner } from '@kuralle-syrinx/core';

export const createBridge = (talker: RealtimeAdapter, thinker: Reasoner): RealtimeBridge =>
  new RealtimeBridge(talker, thinker, 'consult_knowledge', {
    delegateBehavior: 'NON_BLOCKING',
    delegateAckScheduling: 'WHEN_IDLE',
    delegateAnswerScheduling: 'WHEN_IDLE',
  });
```

Also declare the tool with `behavior: 'NON_BLOCKING'` in the adapter's `tools`. The exchange then has four steps:

1. Gemini calls the tool and keeps the conversation open.
2. The bridge sends an acknowledgement at once, with `willContinue: true`. This says that the real answer comes later.
3. The bridge sends the answer. `WHEN_IDLE` waits for the model to stop speaking. The default, `INTERRUPT`, speaks the answer immediately.
4. If the caller interrupts, Gemini can cancel the call. The adapter reports `tool_call_cancelled`, and the bridge stops the Thinker.

OpenAI Realtime uses the same bridge and delegate tool. Its Syrinx adapter does not report `supportsToolBehavior`, so these scheduling options have no effect there.

### Pattern 1: one reply, two models

Spike C brings the same idea to a cascade. The Talker labels each turn `DIRECT` or `THINK`. For `THINK`, it speaks a short lead-in while the Thinker starts in parallel.

```text
caller ─▶ STT ─▶ Talker ─ DIRECT ─▶ short reply ─────────────▶ TTS
                   │
                   └──── THINK ──▶ "Let me check that." ─────▶ TTS
                           │                                    ▲
                           └──▶ Thinker: embed, search, answer ─┘
```

The label is the routing decision, so no separate classifier call is needed. Both parts form one reply in one turn. An interruption therefore stops both through the same `AbortSignal`.

Since 6.1.0, import `createTalkerThinkerReasoner` from `@kuralle-syrinx/core` instead of copying this code. The built-in version takes one options object: `{ talker, thinker }`.

This is the reasoner we ran live on 6.0.1, in `talker-thinker.ts`:

```ts
import type { Reasoner, ReasonerTurn, ReasoningPart } from '@kuralle-syrinx/core';

type Route = 'direct' | 'think' | 'unlabelled';

export function readRoute(text: string): { route: Route; spoken: string } | undefined {
  const label = /^\s*(DIRECT|THINK):\s*(?=\S)/.exec(text);
  if (label) return { route: label[1] === 'THINK' ? 'think' : 'direct', spoken: text.slice(label[0].length) };
  if (/^\s*(DIRECT|THINK):\s*$/.test(text)) return undefined;
  const couldBecomeLabel = ['DIRECT:', 'THINK:'].some((prefix) => prefix.startsWith(text.trimStart()));
  return couldBecomeLabel ? undefined : { route: 'unlabelled', spoken: '' };
}

class Background {
  private readonly parts: ReasoningPart[] = [];
  private wake: () => void = () => undefined;
  private settled = false;

  constructor(source: AsyncIterable<ReasoningPart>) {
    void this.pump(source);
  }

  private async pump(source: AsyncIterable<ReasoningPart>): Promise<void> {
    try {
      for await (const part of source) {
        this.parts.push(part);
        this.wake();
      }
    } catch (error) {
      const cause = error instanceof Error ? error : new Error(String(error));
      this.parts.push({ type: 'error', cause, recoverable: true });
    } finally {
      this.settled = true;
      this.wake();
    }
  }

  async *drain(): AsyncGenerator<ReasoningPart> {
    while (true) {
      const part = this.parts.shift();
      if (part) yield part;
      else if (this.settled) return;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}

export function createTalkerThinkerReasoner(talker: Reasoner, thinker: Reasoner): Reasoner {
  return {
    async *stream(turn: ReasonerTurn): AsyncGenerator<ReasoningPart> {
      const stop = new AbortController();
      const signal = AbortSignal.any([turn.signal, stop.signal]);
      const think = () => new Background(thinker.stream({ ...turn, signal }));
      let background: Background | undefined;
      let route: Route | undefined;
      let label = '';
      let spoken = '';
      try {
        for await (const part of talker.stream({ ...turn, signal })) {
          if (part.type === 'text-delta') {
            let text = part.text;
            if (route === undefined) {
              label += text;
              const decided = readRoute(label);
              if (!decided) continue;
              route = decided.route;
              text = decided.spoken;
              if (route !== 'direct') background = think();
              if (route === 'unlabelled') break;
            }
            if (text) {
              spoken += text;
              yield { type: 'text-delta', text };
            }
          } else if (part.type === 'finish' && route === 'direct') {
            yield { ...part, text: spoken };
            return;
          } else if (part.type === 'error') {
            if (route === 'direct') {
              yield part;
              return;
            }
            break;
          }
        }
        if (turn.signal.aborted) return;
        background ??= think();
        if (spoken) {
          spoken += ' ';
          yield { type: 'text-delta', text: ' ' };
        }
        for await (const part of background.drain()) {
          if (part.type === 'text-delta') spoken += part.text;
          yield part.type === 'finish' ? { ...part, text: spoken } : part;
        }
      } finally {
        stop.abort();
      }
    },
  };
}
```

It is a plain `Reasoner`, so it works anywhere Syrinx accepts one. If the Talker forgets its label, the code discards that text and waits for the Thinker.

The Talker prompt does the rest. This is the one we measured:

```text
You are the fast voice of a university support line. A slower specialist with the records runs behind you.
Start every reply with exactly one label.
DIRECT: then a short spoken answer. Use it only for greetings, thanks, small talk, or when you must ask the caller to repeat.
THINK: then one spoken sentence of five to eight words that names what you are checking. Use it for everything else.
After THINK: never state a fact, a policy, a date or a number, and never ask a question. End the sentence with a period.
Example: THINK: Let me check that application deadline.
```

### Pattern 1 results

The Talker was `gpt-6-luna` with effort `none`. The Thinker was the unchanged baseline agent, with Vectorize and `gpt-4.1-mini`. All times start at the end-of-turn signal.

| Measurement | Median (range), 9 turns |
|---|---|
| First audio, the lead-in | 409 ms (303–1,433) |
| Lead-in length | 2,880 ms (2,440–3,440) |
| Grounded answer ready to play | 1,704 ms (1,348–4,074) |
| Grounded answer heard | 3,365 ms (2,783–4,873) |
| Silence between lead-in and answer | 0 ms on every turn |

The Talker hid the whole Thinker delay. The caller never heard a gap, even when the Thinker took four seconds.

The cost is just as clear. The answer was ready at 1.7 seconds but had to wait for the lead-in to finish. The caller heard it at 3.4 seconds, while the plain baseline started its answer at 1.4 seconds.

So Pattern 1 improves the feel of a slow agent. It does not make the answer arrive sooner. Use it when your Thinker takes longer than the lead-in, and keep the lead-in short.

We also interrupted the agent six times while the Thinker was working. The Thinker's signal aborted immediately. The client received `audio_clear` after 234 to 415 ms, no stale audio followed, and the next turn worked normally.

### Pattern 2: the Thinker works across turns

Pattern 1 holds the turn until the answer is ready. For work that takes ten seconds or more, let the Talker finish its turn and keep chatting. The Thinker speaks when it is done and the line is quiet.

Since 6.1.0, use `BackgroundThinker` from `@kuralle-syrinx/core`. The code below is our 6.0.1 prototype, kept to show how it works.

Syrinx 6.0.1 already had most of the parts:

| Need | What exists in `@kuralle-syrinx/core` |
|---|---|
| Speak without a caller turn | The `inject.message` packet |
| Know when the caller talks | `vad.speech_started` and `eos.turn_complete` |
| Know when the agent stops | `tts.playout_progress` with `complete: true` |
| Run beside the pipeline | Any `VoicePlugin` in its own slot |

An `inject.message` packet speaks as soon as it is handled. The plugin below adds the missing `WHEN_IDLE` rule. Save it as `background-thinker.ts` beside `talker-thinker.ts`:

```ts
import {
  Route,
  type PipelineBus,
  type PluginConfig,
  type Reasoner,
  type ReasonerTurn,
  type ReasoningPart,
  type VoicePlugin,
} from '@kuralle-syrinx/core';
import { readRoute } from './talker-thinker.js';

export class BackgroundThinker implements VoicePlugin {
  private bus: PipelineBus | undefined;
  private stops: Array<() => void> = [];
  private job: AbortController | undefined;
  private answer: string | undefined;
  private contextId = '';
  private callerSpeaking = false;
  private agentBusy = false;

  constructor(private readonly thinker: Reasoner) {}

  async initialize(bus: PipelineBus, _config: PluginConfig): Promise<void> {
    this.bus = bus;
    this.stops = [
      bus.on('vad.speech_started', () => { this.callerSpeaking = true; }),
      bus.on('eos.turn_complete', ({ contextId }) => {
        this.contextId = contextId;
        this.callerSpeaking = false;
        this.agentBusy = true;
      }),
      bus.on('tts.playout_progress', ({ complete }) => {
        if (!complete) return;
        this.agentBusy = false;
        this.deliverWhenIdle();
      }),
      bus.on('interrupt.tts', () => { this.agentBusy = false; }),
    ];
  }

  start(turn: ReasonerTurn): void {
    this.cancel();
    const job = new AbortController();
    this.job = job;
    void this.think({ ...turn, signal: job.signal });
  }

  cancel(): void {
    this.job?.abort();
    this.job = undefined;
    this.answer = undefined;
  }

  async close(): Promise<void> {
    this.cancel();
    for (const stop of this.stops.splice(0)) stop();
    this.bus = undefined;
  }

  private async think(turn: ReasonerTurn): Promise<void> {
    let text = '';
    try {
      for await (const part of this.thinker.stream(turn)) {
        if (part.type === 'text-delta') text += part.text;
        if (part.type === 'error') throw part.cause;
      }
    } catch (error) {
      if (turn.signal.aborted) return;
      console.error('Background thinker failed:', error);
      text = 'Sorry, I could not find that. Would you like me to try again?';
    }
    if (turn.signal.aborted) return;
    this.answer = text;
    this.deliverWhenIdle();
  }

  private deliverWhenIdle(): void {
    if (!this.bus || !this.answer || this.callerSpeaking || this.agentBusy) return;
    const text = this.answer;
    this.answer = undefined;
    this.agentBusy = true;
    this.bus.push(Route.Main, {
      kind: 'inject.message',
      contextId: `${this.contextId}:thinker`,
      timestampMs: Date.now(),
      text,
    });
  }
}

export function createInteractiveTalker(talker: Reasoner, background: BackgroundThinker): Reasoner {
  return {
    async *stream(turn: ReasonerTurn): AsyncGenerator<ReasoningPart> {
      let label = '';
      let spoken: string | undefined;
      for await (const part of talker.stream(turn)) {
        if (part.type === 'finish') {
          yield { ...part, text: spoken ?? '' };
        } else if (part.type !== 'text-delta') {
          yield part;
        } else if (spoken !== undefined) {
          spoken += part.text;
          yield part;
        } else {
          label += part.text;
          const decided = readRoute(label);
          if (!decided) continue;
          if (decided.route !== 'direct') background.start(turn);
          spoken = decided.route === 'unlabelled' ? 'Let me check that for you.' : decided.spoken;
          yield { type: 'text-delta', text: spoken };
          if (decided.route === 'unlabelled') {
            yield { type: 'finish', reason: 'stop', text: spoken };
            return;
          }
        }
      }
    },
  };
}
```

An ordinary interruption does not stop the background job, because the caller may only be chatting. A new question replaces it. Call `cancel()` when the caller says "never mind".

Register the plugin on a session that you build yourself. This function adds the two parts that Pattern 2 needs:

```ts
import type { Reasoner, VoiceAgentSession } from '@kuralle-syrinx/core';
import { ReasoningBridge } from '@kuralle-syrinx/aisdk';
import { BackgroundThinker, createInteractiveTalker } from './background-thinker.js';

export function registerTalkerAndThinker(session: VoiceAgentSession, talker: Reasoner, thinker: Reasoner): void {
  const background = new BackgroundThinker(thinker);
  session.registerPlugin('bridge', new ReasoningBridge(createInteractiveTalker(talker, background)));
  session.registerPlugin('thinker', background);
}
```

Include `bridge: {}` and `thinker: {}` in the session's `plugins`, next to `stt` and `tts`. Call the function before `session.start()`.

We tested Pattern 2 against a real `VoiceAgentSession` with stand-in models and speech. We have not measured it on a live call.

The built-in `BackgroundThinker` includes the idle check. One limit remains: `withVoice` in `@kuralle-syrinx/cf-agents` has no way to register extra plugins, so Pattern 2 needs a session that you build yourself.

### Choose an architecture

| | Pure cascade | Cascaded Talker and Thinker | Native realtime |
|---|---|---|---|
| Median server TTFA | 487 ms | 409 ms to the lead-in | Not measured the same way |
| Median voice-to-voice | 1,640 ms | 1,462 ms to the lead-in | 1,346 ms, 2 turns on OpenAI Realtime |
| Estimated cost per minute | $0.016 | $0.021, plus Thinker tokens | $0.015 to $0.048, plus repeated context |
| Lock-in | Low. Swap each stage | Low. Swap each model | High. One model hears, thinks and speaks |
| Grounding | Direct. Your LLM writes every word | Strong, if the Talker obeys its prompt | Depends on the model calling your tool |
| Interruptions | Syrinx stops the LLM and TTS | The same, and the Thinker stops too | The provider detects speech, Syrinx clears playback |
| Choose it when | Facts fit in a prompt or are fast to fetch | Answers need slow tools or a stronger model | Tone, emotion and natural overlap matter most |

The costs are estimates from list prices on 2026-12-25. They assume 30 seconds of caller speech and 30 seconds of agent speech in each minute. The Talker and Thinker figure assumes four lead-ins per minute.

- Cascade: [Deepgram](https://deepgram.com/pricing) Nova-3 at $0.0048 per minute, Aura-2 at $0.030 per 1,000 characters, and under $0.001 of GPT-6 Luna.
- Native realtime: [OpenAI](https://developers.openai.com/api/docs/pricing) `gpt-realtime-2.1-mini` at the low end and `gpt-realtime-2.1` at the high end. These models also bill earlier audio again as context, so long calls cost more.

Cloudflare and phone carrier charges are not included. We did not price Gemini Live.

## Standard Operating Procedure: Cut Your Cascaded Voice Agent Under 1 Second

### Purpose and scope

Use this procedure to bring the median server TTFA of a Syrinx cascade below 1,000 ms. It covers agents hosted with `withVoice` on Cloudflare Workers.

It does not cover phone carriers, native realtime models or the caller's own network.

### Prerequisites

- Node.js 22 or later.
- A Cloudflare account and Wrangler, signed in with `npx wrangler login`.
- Wrangler 4.105.0 or later. Older versions run a local Workers runtime that `agents` 0.19 does not support.
- A Worker that already runs a Syrinx cascade. If you do not have one, follow [Deploy on Cloudflare Workers](/guides/deploy-on-cloudflare/) first.
- `DEEPGRAM_API_KEY` and `OPENAI_API_KEY`, stored as Worker secrets. Step 11 also needs `CARTESIA_API_KEY`.
- Durable Objects placed in US-East with the location hint `enam`, near the provider APIs.

### Steps

1. Install the packages.

   ```bash
   npm install agents@0.19 ai@7 @ai-sdk/openai@4 @kuralle-syrinx/core@6.1.0 @kuralle-syrinx/aisdk@6.1.0 \
     @kuralle-syrinx/cf-agents@6.1.0 @kuralle-syrinx/deepgram@6.1.0 @kuralle-syrinx/ws@6.1.0
   ```

2. Save this probe as `measure.mjs`. It sends five typed questions and prints the server timing for each reply.

   ```js
   const [url, question = 'What is the application deadline?'] = process.argv.slice(2);
   const socket = new WebSocket(url);
   socket.binaryType = 'arraybuffer';
   let turn = 0;
   const ask = () => socket.send(JSON.stringify({ type: 'text', contextId: `probe-${++turn}`, text: question }));
   socket.onmessage = ({ data }) => {
     if (typeof data !== 'string') return;
     const message = JSON.parse(data);
     if (message.type === 'ready') ask();
     if (message.type === 'turn_latency') {
       const { ttfaMs, llmTtftMs, textAggregationMs, ttsTtfbMs, unattributedMs } = message;
       console.log({ turn, ttfaMs, llmTtftMs, textAggregationMs, ttsTtfbMs, unattributedMs });
     }
     if (message.type === 'tts_end') turn < 5 ? ask() : socket.close();
   };
   ```

3. Measure your baseline. Replace the address with your own voice endpoint.

   ```bash
   node measure.mjs "wss://<worker>/agents/voice-agent/baseline-1"
   ```

4. Write down the median of each field, and find the largest one.

   | Largest field | Likely cause | Go to |
   |---|---|---|
   | `llmTtftMs` | Retrieval, tools or hidden reasoning | Steps 5 and 6 |
   | `textAggregationMs` | A long first sentence | Step 8 |
   | `ttsTtfbMs` | The voice provider | Step 11 |

5. Remove serial retrieval. If your facts fit in a prompt, put them in the system prompt and delete the lookup. If they do not fit, keep the lookup and plan for step 12.

6. Set the model and turn off reasoning. This complete Worker includes this step and steps 7 to 9:

   ```ts
   import { Agent, routeAgentRequest } from 'agents';
   import { createOpenAI } from '@ai-sdk/openai';
   import { fromStreamText } from '@kuralle-syrinx/aisdk';
   import { withVoice } from '@kuralle-syrinx/cf-agents';
   import { DeepgramFluxSTTPlugin, DeepgramTTSPlugin } from '@kuralle-syrinx/deepgram';
   import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';

   interface Env extends Record<string, unknown> {
     DEEPGRAM_API_KEY: string;
     OPENAI_API_KEY: string;
   }

   const SYSTEM = `You are a friendly university support assistant on a phone call.
   Start with the direct answer in one short sentence. Use at most three sentences and no markdown.
   Use only the facts below. If they do not cover the question, say so and offer the registrar.

   FACTS
   Computer Science Masters application deadline: March 31.
   In-state tuition is $15,000 per semester. Mandatory fees are $800 per semester.`;

   export class VoiceAgent extends withVoice<Env, typeof Agent<Env>>(Agent<Env>, {
     stt: (env) => ({
       plugin: new DeepgramFluxSTTPlugin(createWorkersSocket),
       config: {
         api_key: env.DEEPGRAM_API_KEY,
         sample_rate: 16000,
         eot_threshold: 0.85,
         eager_eot_threshold: 0.3,
       },
     }),
     tts: (env) => ({
       plugin: new DeepgramTTSPlugin(createWorkersSocket),
       config: { api_key: env.DEEPGRAM_API_KEY, model: 'aura-2-thalia-en', sample_rate: 16000 },
     }),
     reasoner: (env) => fromStreamText({
       model: createOpenAI({ apiKey: env.OPENAI_API_KEY })('gpt-6-luna'),
       system: SYSTEM,
       providerOptions: { openai: { reasoningEffort: 'none' } },
     }),
     speculative: true,
   }) {}

   export default {
     async fetch(request: Request, env: Env): Promise<Response> {
       const response = await routeAgentRequest(request, env, { locationHint: 'enam' });
       return response ?? new Response('Not found', { status: 404 });
     },
   };
   ```

7. Turn on speculation. Set `speculative: true` and use a turn detector that signals early. In the Worker above, `DeepgramFluxSTTPlugin` with `eager_eot_threshold` does this.

8. Make the first sentence short. Ask for the direct answer first, in one short sentence. Syrinx speaks the first clause of 25 characters or more, then each full sentence.

9. Place the session near the providers. Pass `locationHint: 'enam'` to `routeAgentRequest`. The hint applies only when an object is created, so use a new session name to test it.

10. Deploy the Worker.

    ```bash
    npx wrangler deploy
    ```

11. Optional: try Cartesia Sonic-3. Install `@kuralle-syrinx/cartesia@6.1.0`, add `CARTESIA_API_KEY` to `Env`, and replace the `tts` field with this stage:

    ```ts
    import { CartesiaTTSPlugin } from '@kuralle-syrinx/cartesia';
    import { createWorkersSocket } from '@kuralle-syrinx/ws/workers';

    export const cartesiaVoice = (env: { CARTESIA_API_KEY: string }) => ({
      plugin: new CartesiaTTSPlugin(createWorkersSocket),
      config: { api_key: env.CARTESIA_API_KEY, model_id: 'sonic-3', sample_rate: 16000 },
    });
    ```

12. Optional: hide a slow agent. If you kept retrieval or tools, wrap your agent with a Talker, as in [Pattern 1](#pattern-1-one-reply-two-models), and use the result as `reasoner`:

    ```ts
    import { TALKER_THINKER_PROMPT_MIXIN, createTalkerThinkerReasoner, type Reasoner } from '@kuralle-syrinx/core';
    import { fromStreamText } from '@kuralle-syrinx/aisdk';
    import { createOpenAI } from '@ai-sdk/openai';

    export function withTalker(apiKey: string, talkerPrompt: string, thinker: Reasoner): Reasoner {
      const talker = fromStreamText({
        model: createOpenAI({ apiKey })('gpt-6-luna'),
        system: `${talkerPrompt}\n\n${TALKER_THINKER_PROMPT_MIXIN}`,
        providerOptions: { openai: { reasoningEffort: 'none' } },
      });
      return createTalkerThinkerReasoner({ talker, thinker });
    }
    ```

### Verification checks

1. Confirm that the effort setting reaches OpenAI. Save this as `check-effort.ts`:

   ```ts
   import { createOpenAI } from '@ai-sdk/openai';
   import { generateText } from 'ai';

   const openai = createOpenAI({
     apiKey: process.env.OPENAI_API_KEY,
     fetch: async (url, init) => {
       console.log(JSON.parse(String(init?.body)).reasoning);
       return fetch(url, init);
     },
   });

   const { usage } = await generateText({
     model: openai('gpt-6-luna'),
     prompt: 'What is 17 times 23?',
     providerOptions: { openai: { reasoningEffort: 'none' } },
   });
   console.log(usage.outputTokenDetails.reasoningTokens);
   ```

   Run it with `npx tsx check-effort.ts`. Expect `{ effort: 'none' }`, then `0`.

2. Measure again with a new session name.

   ```bash
   node measure.mjs "wss://<worker>/agents/voice-agent/after-1"
   ```

3. Compare the medians with these targets. The last column is our measured median for spoken turns with Spike A.

   | Field | Target | Spike A median |
   |---|---|---|
   | `ttfaMs` | Under 1,000 ms | 487 ms |
   | `llmTtftMs` | Under 500 ms | 228 ms |
   | `textAggregationMs` | Under 200 ms | 115 ms |
   | `ttsTtfbMs` | Under 250 ms | 145 ms |
   | `unattributedMs` | 0 ms | 0 ms |

4. Speak to the agent. Typed questions skip STT, so they cannot test turn detection or speculation. Pause in the middle of a sentence and check that the agent waits.

5. Ask a question that your facts do not cover. Expect the agent to say that it does not know.

### Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| `llmTtftMs` jumps on harder questions | The effort setting is missing or was dropped | Set `reasoningEffort: 'none'` and repeat check 1. On AI SDK 6, also add `forceReasoning: true` |
| Replies are fast but arithmetic is wrong | Effort `none` weakens multi-step answers | Use a tool, or send those questions to a Thinker |
| `speculative: true` changes nothing, and 6.1.0 logs a warning | The STT plugin sends no early signal | Use Deepgram Flux with `eager_eot_threshold` |
| The agent answers half a question | The Flux thresholds are too eager | Raise `eot_threshold` to 0.85 |
| Later sentences start late on a busy call | Deepgram allows 20 flushes in 60 seconds. Syrinx uses 15 for sentences | Ask for fewer, longer sentences, or use Cartesia |
| `textAggregationMs` is high after "The deadline is March 31." | A period after a digit may be a decimal point, so Syrinx waits for more text | Ask for wording such as "March 31 is the deadline." |
| Only the first turn is slow | New connections and a cold start | Report first turns separately from later ones |
| A session fails with `prompt_cache_key` too long | An older version sends the session ID as OpenAI's cache key, which has a limit of 64 characters | Upgrade to 6.1.0 and Kuralle 0.28 or later, or use shorter session IDs |
| A stage shows 0 ms | The Workers clock [moves only after I/O](https://developers.cloudflare.com/workers/runtime-apis/performance/) | Compare totals and medians, not single stages |

To undo a deployment, run `npx wrangler rollback`.

## Reference: options used in this post

| Package | Option | Value | Tradeoff |
|---|---|---|---|
| `@ai-sdk/openai` | `reasoningEffort` | `'none'` | Faster first token, weaker multi-step answers |
| `@ai-sdk/openai` | `forceReasoning` | `true` | Needed only on AI SDK 6. `@ai-sdk/openai` 4 does not need it |
| `@kuralle-syrinx/cf-agents` | `speculative` | `true` | Discarded drafts cost LLM calls |
| `@kuralle-syrinx/deepgram` | `eot_threshold` | `0.85` | Fewer split turns, slightly slower turn end |
| `@kuralle-syrinx/deepgram` | `eager_eot_threshold` | `0.3` | Earlier drafts, more of them discarded |
| `@kuralle-syrinx/deepgram` | `flush_on_sentence` | `true` (default) | Uses the flush allowance |
| `@kuralle-syrinx/cartesia` | `model_id` | `'sonic-3'` (default) | An alias, so the model behind it can change |
| `@kuralle-syrinx/core` | `firstFragmentMinChars` | `25` (default) | Not available through `withVoice` |
| `@kuralle-syrinx/realtime` | `delegateBehavior` | `'NON_BLOCKING'` | Works only with Gemini Live |

## Honest limits and methodology

**Setup.** We deployed temporary test Workers to the reference deployment on 2026-12-25 and then rolled back to 6.0.1. Test sessions used Durable Objects with the `enam` location hint.

**Client.** One client in Sri Lanka sent recorded speech at normal speed. The round trip was 51 ms (45–86) to the Cloudflare edge and 252 ms (240–262) to the Durable Object. Server TTFA leaves this out. Voice-to-voice includes it.

**Samples.** Each arm has 9 turns: three questions in three sessions. That is enough to see a drop from 1,358 to 487 ms. It is not enough to rank A, B and C, or to state a 95th percentile.

**Warm and cold.** We did not force cold starts. First turns of a session are in the results and explain most slow outliers.

**Different work.** The arms are not identical workloads. The baseline used another model and prompt, and its replies differ. On two questions outside its knowledge base, the baseline invented policy. Luna, told to use only the listed facts, declined to answer.

**Two test builds.** Main results use the published packages. The unset-effort pipeline result (654 ms against 500 ms) and the first Flux row come from a build with the eager flush patch. The interruption trials used that build too.

**A failed session.** One Talker and Thinker session failed because our test session ID was longer than 64 characters. We excluded its three turns, shortened the ID and ran the session again.

**An older comparison.** The 6.0.0 row, the first 6.0.1 row and the native realtime figure come from earlier runs that day. The realtime figure has only 2 turns, so treat it as a hint.

**Code checks.** Every TypeScript sample type-checks against the 6.1.0 source. We ran the 6.0.1 version of the complete Worker and the probe locally, with live Deepgram and a stand-in for OpenAI. The live numbers come from equivalent code in the reference Worker.

**Not tested.** We did not test phone calls, noisy audio, callers in other regions, load or long conversations. We also did not test Gemini Live, or Pattern 2 on a live call.

## Related pages

- [Deploy on Cloudflare Workers](/guides/deploy-on-cloudflare/)
- [Talk and think at the same time](/guides/talking-thinking/)
- [Reasoner reference](/reference/reasoner/)
- [Observability](/reference/observability/)
- [Speech-to-text options](/providers/stt/)
- [Text-to-speech options](/providers/tts/)
