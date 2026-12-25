---
title: Reconfigure STT
description: Change key terms, end-of-turn thresholds or language on a live Deepgram STT connection with the stt.reconfigure packet.
---

You can change speech recognition settings during a call. For example, add product names when the caller reaches the ordering step.

## Send a change

Push an `stt.reconfigure` packet. Put the changes in `partial`. Fields you leave out stay as they are.

```ts
import { Route, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function expectOrderNumbers(session: VoiceAgentSession): void {
  session.bus.push(Route.Main, {
    kind: 'stt.reconfigure',
    contextId: session.currentContextId,
    timestampMs: Date.now(),
    partial: { keyterms: ['order number', 'refund'], eotTimeoutMs: 8000 },
  });
}
```

## Fields

| Field | Type | Meaning |
|---|---|---|
| `keyterms` | `string[]` | Words to favour |
| `eotThreshold` | `number` | Confidence needed to end a turn |
| `eagerEotThreshold` | `number` | Lower confidence that starts a reply early |
| `eotTimeoutMs` | `number` | Silence that always ends a turn |
| `endpointingMs` | `number` | Silence before an utterance ends |
| `vadThreshold` | `number` | Speech detection threshold |
| `languageHints` | `string[]` | Likely languages |
| `language` | `string` | Switch to this language |
| `contextText` | `string` | Text that helps recognition |

A provider applies the fields it understands and ignores the rest.

## Provider support

| Provider | How it applies a change |
|---|---|
| Deepgram Flux | Sends a message on the open connection |
| Deepgram Nova | Reconnects with the new settings |
| ElevenLabs, Google, Grok | Not supported. Syrinx logs a warning and continues |

With Nova, send a change between turns, not while the caller speaks. Reconnecting takes time.

Flux does not switch `language`. Use `languageHints` with a multilingual Flux model.

## Related pages

- [Speech-to-text](/providers/stt/)
- [Packets](/reference/packets/)
