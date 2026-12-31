# @kuralle-syrinx/turn-detector

End-of-turn detection for [Syrinx](https://github.com/kuralle/syrinx) voice agents. A small audio model listens to the whole call and decides whether a pause means that the caller has finished.

The model runs as WebAssembly on Node.js 22 and Cloudflare Workers. It is compiled into the package, so there is nothing to download and no native dependency. It understands English.

## Install

```bash
npm install @kuralle-syrinx/turn-detector @kuralle-syrinx/silero-vad @kuralle-syrinx/core
```

## Use as a plugin

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { TurnDetectorPlugin } from '@kuralle-syrinx/turn-detector';
import { SileroVADPlugin } from '@kuralle-syrinx/silero-vad';

const session = new VoiceAgentSession({
  plugins: { stt: { emit_eos_on_final: false }, vad: {}, eos: {} },
  endpointingOwner: 'smart_turn',
});
session.registerPlugin('vad', new SileroVADPlugin());
session.registerPlugin('eos', new TurnDetectorPlugin());
```

Add `stt`, `bridge` and `tts` plugins to complete the agent. Set `emit_eos_on_final: false` on STT, so that only one component ends the turn.

The same code runs on Workers. If your bundler does not use the `workerd` condition, import from `@kuralle-syrinx/turn-detector/workers`.

## How it decides

The model gives a new score every 160 ms, also while the caller is silent. The turn ends when the score passes the threshold. If the words sound unfinished, such as "and" or "um", the turn stays open. Words alone never end a turn.

## Options

| Key | Default | Meaning |
|---|---|---|
| `probability_threshold` | `0.17` | Score needed to end the turn. Raise it to interrupt callers less and answer later. `0.3` suits callers who pause a lot |
| `finalize_delay_ms` | `250` | Wait after a complete sentence. If STT reports a flush in progress, the turn also waits for its last words, up to `max_delay_ms`. If they leave the sentence unfinished, the turn stays open |
| `incomplete_fallback_ms` | `2000` | Longest silence before the turn ends when the model still hears an unfinished turn |
| `semantic_defer_fallback_ms` | `1500` | Longest silence before the turn ends when only the words sound unfinished |
| `max_delay_ms` | `2000` | Longest wait for STT |
| `max_turn_duration_ms` | `60000` | Longest turn, counted from the caller's first speech. It still ends if background noise never lets the line go quiet |
| `early_analysis_ms` | `0` (off) | Quiet time before checking the score early. On a yes, STT is flushed during the pause, so the turn can end as soon as VAD confirms it. Try `96`. Adds STT flushes, and answers callers who pause while explaining too soon more often |
| `semantic_endpointing_enabled` | `true` | Also check whether the words form a finished thought |

## Use another language

The model was trained and tested on English speech only, and the built-in word check knows only English. Test both with your callers.

To judge by the sound alone, set `semantic_endpointing_enabled` to `false`. To judge the words of your language, pass your own function as the second argument. It gets the caller's words so far, and `complete: false` keeps the turn open for longer:

```ts
import { TurnDetectorPlugin, openTurnModel, type ScoreWords } from '@kuralle-syrinx/turn-detector';

declare function finishedInSinhala(text: string): boolean;

const scoreSinhala: ScoreWords = (text) =>
  finishedInSinhala(text)
    ? { complete: true, label: 'complete', confidence: 0.8 }
    : { complete: false, label: 'incomplete', confidence: 0.8 };

export const eos = new TurnDetectorPlugin(openTurnModel, scoreSinhala);
```

`TurnDetectorInteractionPolicy` takes the same two arguments.

## Use as an interaction policy

`TurnDetectorInteractionPolicy` makes the same decision from the session's policy seam. Do not register `TurnDetectorPlugin` with it.

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { TurnDetectorInteractionPolicy } from '@kuralle-syrinx/turn-detector';

export const session = new VoiceAgentSession({
  plugins: { stt: {}, vad: {}, bridge: {}, tts: {} },
  interactionPolicy: new TurnDetectorInteractionPolicy(),
});
```

## Use your own model

Pass a function that opens one `TurnModel` for each call:

```ts
import { TurnDetectorPlugin, type TurnModel } from '@kuralle-syrinx/turn-detector';

export const createEos = (openModel: () => TurnModel) => new TurnDetectorPlugin(openModel);
```

`hear(samples)` takes 16 kHz audio and returns a score when it has a new one. `score()` returns the score as of the last sample. Set `probability_threshold` to suit your model.

## Model license

The model is [turn-1-mini](https://huggingface.co/p99lab/turn-1-mini) by p99lab, under the Apache License 2.0. See `wasm/LICENSE` and `wasm/NOTICE`. The weights are p99lab's 8-bit weights, repacked. The code that runs them is a rewrite in Rust.

## Documentation

- [Build a voice agent](https://syrinx.kuralle.com/guides/building-a-voice-agent/)
- [Providers](https://syrinx.kuralle.com/providers/overview/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/turn-detector)

## License

MIT for the code. Apache-2.0 for the model.
