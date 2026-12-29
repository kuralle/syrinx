---
title: Observability
description: Measure latency, usage and errors in a Syrinx voice agent with session events, a metrics exporter and the packet bus.
---

Syrinx reports measurements in four ways. Pick the one that fits.

| You want | Use |
|---|---|
| Latency and errors for one call | Session events |
| One timeline per call, in Langfuse, Honeycomb, Grafana or another tracing tool | `traceCall` |
| Dashboards and alerts | A `MetricsExporter` |
| Every detail | `metric.conversation` packets on the bus |

## Read latency for each turn

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function logTurns(session: VoiceAgentSession): void {
  session.on('turn_latency', (turn) => {
    console.log(turn.turnId, turn.ttfaMs, turn.llmTtftMs, turn.ttsTtfbMs);
  });
  session.on('error', ({ stage, category, message }) => {
    console.error(stage, category, message);
  });
}
```

| `turn_latency` field | Meaning |
|---|---|
| `ttfaMs` | Time from the end of speech to the first audio |
| `anchor` | Start of the clock: `speech_end`, or `eos` if speech end is unknown |
| `eouDelayMs` | Time to decide the turn ended |
| `llmTtftMs` | Time to the model's first token |
| `textAggregationMs` | Time to collect enough text to speak |
| `ttsTtfbMs` | Time to the first audio from TTS |
| `queuedMs` | Time spent waiting for earlier audio |
| `unattributedMs` | Time that no stage accounts for |
| `parts` | The same time as a list, with the owner of each part |
| `fillerUsed` | A filler phrase was spoken first |

### See who took the time

`parts` splits `ttfaMs` into steps that follow each other. Together they add up to `ttfaMs`:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function logDelay(session: VoiceAgentSession): void {
  session.on('turn_latency', ({ ttfaMs, parts }) => {
    console.log(ttfaMs, parts.map(({ name, ms, owner }) => `${name} ${ms} ms (${owner})`).join(', '));
  });
}
```

| `name` | Time spent | `owner` |
|---|---|---|
| `end_of_turn` | Deciding that the caller finished | The `endpointingOwner` |
| `model` | Waiting for the first words of the reply, without tools | `llm` |
| `tools` | Running tools before the first words | The names of the tools |
| `first_sentence` | Collecting enough text to speak | `syrinx` |
| `voice` | Waiting for the first sound | `tts` |
| `unknown` | A step in between was not reported | `unknown` |

Steps that took no time are left out. Browser clients receive `parts` in the `metrics` message.

Compare turns only when they have the same `anchor`. With `eos`, the time spent on end-of-turn detection is missing from `ttfaMs`.

`ttfaMs` stops when audio leaves the session. It excludes the network and the caller's speaker.

## Split LLM time

`llmTtftMs` covers everything the reasoner does before its first token, including retrieval. Reasoners that yield `stage-timing` parts split it further:

| Metric | Time spent |
|---|---|
| `reasoner.retrieval_ms` | Searching for facts |
| `reasoner.routing_ms` | Choosing a model or agent |
| `reasoner.tool_ms` | Running a tool |

They arrive as `metric.conversation` packets. Browser clients also receive the turn's total retrieval time as `retrievalMs` in the `metrics` message. The field is absent when the reasoner reports no retrieval.

`retrievalMs` is part of `llmTtftMs`, so do not add the two. The Kuralle adapter reports retrieval for you. For your own reasoner, see [Report where the time goes](/reference/reasoner/#report-where-the-time-goes).

## Read start-up time

The `session_start` event reports `totalMs`, `transportMs`, `admissionMs`, `pluginInitMs` and `unattributedMs`. High `pluginInitMs` usually means a provider was slow to connect.

## Trace each call

`traceCall` sends every call to a tracing tool that accepts OpenTelemetry over HTTP. It needs no OpenTelemetry package and works on Node.js and Workers. Call it before `session.start()`:

```ts
import { traceCall, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function trace(session: VoiceAgentSession, sessionId: string) {
  return traceCall(session, {
    endpoint: 'https://otel.example.com',
    headers: { authorization: `Bearer ${process.env.OTEL_TOKEN ?? ''}` },
    sessionId,
    serviceName: 'order-line',
  });
}
```

With `withVoice`, return the same options, without `sessionId`, from `tracing: (env) => ({ … })`.

| Span | Covers |
|---|---|
| `call` | The whole call, with its end reason, token counts and errors |
| `turn` | From the end of the caller's speech to the end of the reply, with `syrinx.ttfa_ms` and `syrinx.interrupted` |
| `end_of_turn`, `model`, `first_sentence`, `voice` | The steps before the first sound. `model` includes the tools |
| `execute_tool <name>` | One tool call |

Each turn is sent when it ends, and the call when it closes.

| Option | Default | Meaning |
|---|---|---|
| `endpoint` | Required | The collector's address. `/v1/traces` is added if it is missing |
| `sessionId` | Required | Added to `call` and `turn` as `session.id` |
| `headers` | None | For example, the login of your tracing tool |
| `serviceName` | `syrinx` | The name of your service |
| `includeText` | `false` | Also send what was said, tool arguments, tool results and error messages |
| `redact` | None | Receives each span. Return a changed span, or `null` to drop it |
| `onError` | Logs the error | Called when an export fails. The call goes on |

Without `includeText`, no words of the call leave your server. The result has `traceId` and `flush()`. On Node.js, wait for `flush()` after `session.close()` if the process then exits.

## Send metrics to your backend

Implement `MetricsExporter` and pass it to the session:

```ts
import { VoiceAgentSession, type MetricsExporter } from '@kuralle-syrinx/core';

const exporter: MetricsExporter = {
  observeCounter: (name, value, tags) => console.log('counter', name, value, tags),
  observeHistogram: (name, valueMs, tags) => console.log('histogram', name, valueMs, tags),
};

export const session = new VoiceAgentSession({
  plugins: {},
  metricsExporter: exporter,
  observability: { provider: 'deepgram', model: 'nova-3', region: 'enam' },
});
```

| Metric | Type |
|---|---|
| `turn.ttfa_ms`, `turn.eou_delay_ms`, `turn.llm_ttft_ms`, `turn.text_aggregation_ms`, `turn.tts_ttfb_ms`, `turn.unattributed_ms` | Histogram |
| `v2v_ms`, `thinking_ms`, `agent_speech_ms` | Histogram |
| `usage.audioSeconds`, `usage.characters`, `usage.inputTokens`, `usage.outputTokens` | Counter |
| `error.stage` | Counter |
| `acoustic.<signal>` | Counter |

Each metric has a `layer` tag: `infrastructure` or `conversation`. It separates provider and network faults from problems with the dialogue. Do not add session or turn IDs as tags. They create a new time series for every call.

For tests, `InMemoryMetricsExporter` keeps everything in `counters` and `histograms`.

## Useful conversation metrics

These arrive as `metric.conversation` packets with a `name` and a string `value`:

| Name | Watch for |
|---|---|
| `heard_prefix.precision` | `estimated` means the TTS provider sends no word timestamps |
| `failover.*.switched` | A provider failed |
| `twilio.media_chunk_gap`, `telnyx.media_chunk_gap` | Lost phone audio |
| `carrier.*.error` | A DTMF or transfer request failed |
| `llm.finish_reason` | `length` means replies are cut short |
| `talker_thinker.route` | `direct`, `think` or `unlabelled`. Many `unlabelled` turns mean the talker ignores its prompt |
| `speculative.unsupported_stt` | `1` means `speculative: true` does nothing with this STT plugin |

## Read errors

Every component error is reported in three places: the session's `error` event, one `console.error` line on the server and the `error` message to browser clients. LLM failures use `llm.error` as the `stage`, or as the `component` in the browser message.

## Find who is at fault

A `turn.localization` packet labels each turn `infrastructure`, `conversation` or `none`. Start with `infrastructure` turns when callers complain about delay.

## Transport metrics

Both `createVoiceWebSocketServer` and the carrier servers accept `onTransportMetric`. It reports queue depth, dropped frames and connection events.

In the browser, `metrics` messages carry the same timings to your interface. See [Browser client](/reference/browser-client/).

## Related pages

- [Usage and pricing](/reference/usage-and-pricing/)
- [Recording a call](/reference/recording/)
- [Failover and resilience](/guides/failover-and-resilience/)
