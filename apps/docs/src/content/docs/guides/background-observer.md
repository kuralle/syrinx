---
title: Add a background observer
description: Write a Syrinx plugin that reviews each turn in the background and corrects the agent's next reply without speaking.
---

A background observer is a plugin that reviews each turn while the conversation continues. When it finds a problem, it adds a silent note to the reasoner's context. The caller hears nothing, and the next reply improves.

Use an observer for policy checks, missed details or coaching. Do not use one to block a reply, because the current reply has already started.

## Write the observer

The plugin listens for `eos.turn_complete` and starts its check without waiting for it. When the check returns text, the plugin pushes an `inject.message` packet with `mode: 'context'`.

```ts
import {
  Route,
  type PipelineBus,
  type PluginConfig,
  type VoicePlugin,
} from '@kuralle-syrinx/core';

type Evaluate = (userText: string) => Promise<string | null>;

export class PolicyObserver implements VoicePlugin {
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly evaluate: Evaluate) {}

  async initialize(bus: PipelineBus, _config: PluginConfig): Promise<void> {
    this.unsubscribe = bus.on('eos.turn_complete', (turn) => {
      this.evaluate(turn.text)
        .then((note) => {
          if (!note || !this.unsubscribe) return;
          bus.push(Route.Background, {
            kind: 'inject.message',
            contextId: turn.contextId,
            timestampMs: Date.now(),
            text: note,
            mode: 'context',
          });
        })
        .catch((error: unknown) => console.error('Observer failed:', error));
    });
  }

  async close(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}
```

## Register the observer

Add a slot for it in `plugins` and register it before the session starts:

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { PolicyObserver } from './policy-observer.js';

const session = new VoiceAgentSession({
  plugins: { stt: {}, bridge: {}, tts: {}, observer: {} },
  endpointingOwner: 'provider_stt',
});

session.registerPlugin('observer', new PolicyObserver(async (text) =>
  /refund/i.test(text) ? 'Refunds need an order number. Ask for it.' : null,
));
```

Register your `stt`, `bridge` and `tts` plugins as usual. Replace the regular expression with a call to a small model when you need judgement.

## Choose silent or spoken

| `mode` | What happens |
|---|---|
| `'context'` | The text joins the reasoner's context for the next turn. It is never spoken |
| `'speak'` or omitted | The text goes to TTS as assistant output |

Context mode sends the text to the plugin in the **`bridge`** slot, through its `injectContext` method. `ReasoningBridge` supports it. If that slot is empty, the session logs a warning and drops the note.

To use context mode with a realtime model, register the `RealtimeBridge` in the `bridge` slot instead of `realtime`. `withVoice` uses the `realtime` slot, so context mode is not available there.

## Keep it safe and cheap

- Never `await` the check in the packet handler. This keeps it off the reply path.
- Do not send the same note twice.
- Drop a result when a newer turn has already started, if the note only applied to the old turn.

## Related pages

- [Packet reference](/reference/packets/)
- [Observability](/reference/observability/)
- [Reasoner reference](/reference/reasoner/)
