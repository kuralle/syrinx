---
title: Packets
description: Every packet kind on the Syrinx PipelineBus, with its fields, and how to subscribe, push and test packets.
---

Plugins and sessions communicate through packets on `session.bus`. Types come from `@kuralle-syrinx/core`.

## Subscribe

`bus.on` infers the packet type from its kind. It returns a function that unsubscribes.

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function logTranscripts(session: VoiceAgentSession): () => void {
  return session.bus.on('stt.result', ({ contextId, text, confidence }) => {
    console.log(contextId, text, confidence);
  });
}
```

A handler that returns a promise needs a dispatch mode:

```ts
import type { VoiceAgentSession } from '@kuralle-syrinx/core';

export function saveTurns(session: VoiceAgentSession, save: (text: string) => Promise<void>): void {
  session.bus.on('eos.turn_complete', async ({ text }) => save(text), { serial: true });
}
```

| Mode | Behaviour |
|---|---|
| `{ serial: true }` | One at a time, in order. The handler has its own queue |
| `{ concurrent: true }` | Starts at once, without waiting for earlier ones |

The call never waits for your handler. If saving a turn takes three seconds, the agent still answers and can still be interrupted. `session.close()` does not wait either, so finish important work in your own code.

One function that you subscribe to several kinds keeps its packets in order across those kinds. Two separate functions do not wait for each other.

## Push

```ts
import { Route, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function say(session: VoiceAgentSession, text: string): void {
  session.bus.push(Route.Main, {
    kind: 'inject.message',
    contextId: session.currentContextId,
    timestampMs: Date.now(),
    text,
  });
}
```

## Fields on every packet

| Field | Meaning |
|---|---|
| `kind` | The packet kind |
| `contextId` | The turn it belongs to |
| `timestampMs` | When it was created |

## User input

| Kind | Fields |
|---|---|
| `user.audio_received` | `audio`, `sampleRateHz`, `encoding` |
| `user.text_received` | `text` |
| `user.input` | `text` |
| `dtmf.received` | `digit` |

## Speech-to-text

| Kind | Fields |
|---|---|
| `stt.audio` | `audio` |
| `stt.interim` | `text` |
| `stt.partial` | `text` |
| `stt.result` | `text`, `confidence`, `language?`, `provider?`, `isTurnFinal?` |
| `stt.finalize` | None |
| `stt.finalize_status` | `status`: `pending` or `settled` |
| `stt.reconfigure` | `partial` |
| `stt.error` | `component`, `category`, `cause`, `isRecoverable` |

## Voice activity and end of turn

| Kind | Fields |
|---|---|
| `vad.audio`, `eos.audio` | `audio` |
| `vad.speech_started`, `vad.speech_ended`, `vad.speech_activity` | Timing of speech |
| `eos.interim` | `text` |
| `eos.retracted` | None |
| `eos.turn_complete` | `text`, `transcripts`, `endpointingOwner?`, `endpointingReason?` |

## Interruptions

| Kind | Fields |
|---|---|
| `interrupt.detected` | `source`: `vad`, `word` or `client` |
| `interrupt.tts`, `interrupt.llm`, `interrupt.stt` | Stop one stage |
| `turn.change` | A new turn started |

## Reasoning

| Kind | Fields |
|---|---|
| `llm.delta` | `text` |
| `llm.done` | `text` |
| `llm.tool_call` | `toolId`, `toolName`, `toolArgs` |
| `llm.tool_result` | `toolId`, `toolName`, `result` |
| `llm.client_message` | `payload` |
| `llm.error` | `component`, `category`, `cause`, `isRecoverable` |
| `reasoning.suspended`, `reasoning.resume` | A paused run and its answer |
| `delegate.query`, `delegate.result` | A realtime model asked the reasoner |
| `history_compaction` | Old messages were summarised |

## Text-to-speech

| Kind | Fields |
|---|---|
| `tts.text` | `text` |
| `tts.done` | `text` |
| `tts.audio` | `audio`, `sampleRateHz`, `encoding?` |
| `tts.word_timestamps` | `words`: a list of `word`, `startMs`, `endMs` |
| `tts.end` | The reply is fully synthesised |
| `tts.playout_started` | The caller began to hear the reply |
| `tts.playout_progress` | `playedOutMs`, `complete` |
| `tts.error` | `component`, `category`, `cause`, `isRecoverable` |

## Realtime timelines

Only `RealtimeBridge` emits these packets. See [Two timelines](/providers/realtime/#two-timelines-in-one-conversation).

| Kind | Fields |
|---|---|
| `user.turn_committed` | `turnId`, `exchangeId`, `text` |
| `assistant.response_started` | `responseId`, `exchangeId` |
| `assistant.response_completed` | `responseId`, `exchangeId`, `text` |
| `assistant.response_interrupted` | `responseId`, `exchangeId`, `playedOutMs` |
| `realtime.resumption_handle` | The provider's resume token |

`TurnId`, `ResponseId` and `ExchangeId` are distinct types, so TypeScript stops you from mixing them.

## Phone control

| Kind | Fields |
|---|---|
| `dtmf.send` | `digits` |
| `call.transfer` | `mode`, `target`, `summary?`, `announcement?` |

Build them with `dtmfSend` and `callTransfer`. See [Codecs, DTMF and transfer](/telephony/codecs-dtmf-transfer/).

## Session control

| Kind | Fields |
|---|---|
| `inject.message` | `text`, `mode?`. Speaks the text, or adds it as context |
| `mode.switch_requested`, `mode.switch_completed` | Change between text and audio |
| `session.disconnect` | `reason`, `announcement?`. Ends the call after the agent has finished speaking |
| `session.announcement` | `purpose`, `text`. A sentence that Syrinx says itself: `sorry`, `repeat`, `goodbye` or `transfer_failed` |
| `interaction.backchannel` | A short sound that the agent makes while it listens, from an interaction policy |

### End a call politely

```ts
import { Route, sessionDisconnect, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function sayGoodbye(session: VoiceAgentSession): void {
  session.bus.push(Route.Critical, sessionDisconnect(
    session.currentContextId,
    Date.now(),
    'caller_is_done',
    'Thanks for calling. Goodbye.',
  ));
}
```

The agent finishes its sentence, says the announcement, and then the call ends. It no longer listens to the caller. On Twilio and Telnyx, Syrinx waits until the carrier confirms that it played the last word, but not longer than 5 seconds after the expected end. To end a session at once, call `session.close()`.

A speech-to-speech model has its own voice, so Syrinx cannot speak the announcement in a session without a `tts` plugin. Let the model say goodbye first, and then push `session.disconnect` without an announcement. The model's last sentence is still heard to the end.

## Measurements

| Kind | Fields |
|---|---|
| `metric.conversation` | `name`, `value` |
| `usage.recorded` | `stage`, `provider?`, `model?` and usage counts |
| `turn.localization` | `value`, `infrastructureBreached`, `conversationFlagged` |
| `acoustic.signal` | A signal measured from the caller's audio |
| `pipeline.error` | `component`, `category`, `cause`, `isRecoverable` |

See [Observability](/reference/observability/).

## Error categories

`category` is one of `rate_limit`, `network_timeout`, `authentication`, `invalid_input`, `internal_fault` or `resource_exhausted`.

## Add your own kind

The bus forwards kinds it does not know. Prefix yours with your company or project name, such as `acme.sentiment`, so it cannot clash with a future Syrinx kind.

## Related pages

- [Architecture](/reference/architecture/)
- [Testing an agent](/reference/testing/)
