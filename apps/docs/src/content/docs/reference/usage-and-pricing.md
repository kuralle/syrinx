---
title: Usage and pricing
description: Measure provider usage per session, estimate its cost with a price catalogue, and stop a session at a spend limit.
---

Provider plugins report what each stage used. You can turn that into a cost estimate and a spend limit. All exports come from `@kuralle-syrinx/core`.

## Read usage

Each report is a `usage.recorded` packet:

| Field | Stage | Meaning |
|---|---|---|
| `stage` | All | `stt`, `llm` or `tts` |
| `provider`, `model` | All | What was used |
| `audioSeconds` | STT | Seconds of audio transcribed |
| `characters` | TTS | Characters spoken |
| `inputTokens`, `outputTokens`, `totalTokens` | LLM | Token counts |
| `cachedInputTokens`, `reasoningTokens` | LLM | Token detail, where the provider reports it |

When the session closes, the `usage` event gives the totals for each stage.

## Estimate cost

`costOf` prices one report with a catalogue:

```ts
import { DEFAULT_PRICE_CATALOG, costOf, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function logCost(session: VoiceAgentSession): void {
  session.bus.on('usage.recorded', (usage) => {
    const cost = costOf(usage, DEFAULT_PRICE_CATALOG);
    if (cost.usd === null) console.warn('No price for', usage.provider, usage.model);
    else console.log(usage.stage, cost.usd.toFixed(6));
  });
}
```

An unknown model returns `usd: null`, never zero. This stops a missing price from looking like a free call.

### Models in the default catalogue

| Stage | Models |
|---|---|
| STT | Deepgram `nova-3`, `nova-2`, `flux-general-en`. Google `latest_long`, `latest_short`, `chirp_2`. ElevenLabs `scribe_v2_realtime` |
| LLM | OpenAI `gpt-4.1-mini` |
| TTS | Cartesia `sonic-3`. OpenAI `gpt-4o-mini-tts`, `tts-1`. Deepgram `aura-2-thalia-en`. Gemini preview voices. ElevenLabs flash, turbo and multilingual |

Grok has no price in the catalogue. Prices change, so check them against your provider's price list. Pass your own `PriceCatalog` to add models or agreed rates.

## Limit spend

`SpendCapGuard` adds up cost and tells you when it passes a limit. It does not stop the session. You decide what to do.

```ts
import { SpendCapGuard, type VoiceAgentSession } from '@kuralle-syrinx/core';

export function limitSpend(session: VoiceAgentSession, maxUsd: number): void {
  const guard = new SpendCapGuard({ maxUsd });
  session.bus.on('usage.recorded', (usage) => {
    guard.record(usage);
    if (guard.check().exceeded) void session.close();
  });
}
```

The guard ignores usage that has no price. Add a price for every model you use, or the limit will not count it.

## Related pages

- [Observability](/reference/observability/)
- [Providers](/providers/overview/)
