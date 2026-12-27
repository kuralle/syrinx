# @kuralle-syrinx/pipecat-smart-turn

End-of-turn detection for [Syrinx](https://github.com/kuralle/syrinx) voice agents. It uses the Pipecat Smart Turn v3 model to decide whether a pause means that the caller has finished.

The default model runs on `onnxruntime-node`, so it needs Node.js 22. On Cloudflare Workers, supply your own predictor.

## Install

```bash
npm install @kuralle-syrinx/pipecat-smart-turn @kuralle-syrinx/silero-vad @kuralle-syrinx/core
```

## Use as a plugin

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { PipecatEOSPlugin } from '@kuralle-syrinx/pipecat-smart-turn';
import { SileroVADPlugin } from '@kuralle-syrinx/silero-vad';

const session = new VoiceAgentSession({
  plugins: { stt: { emit_eos_on_final: false }, vad: {}, eos: {} },
  endpointingOwner: 'smart_turn',
});
session.registerPlugin('vad', new SileroVADPlugin());
session.registerPlugin('eos', new PipecatEOSPlugin());
```

Add `stt`, `bridge` and `tts` plugins to complete the agent. Set `emit_eos_on_final: false` on STT, so that only one component ends the turn.

## Options

| Key | Default | Meaning |
|---|---|---|
| `probability_threshold` | `0.5` | Confidence needed to end the turn |
| `finalize_delay_ms` | `250` | Wait after a complete sentence. If STT reports a flush in progress, the turn also waits for its last words, up to `max_delay_ms`. If they leave the sentence unfinished, the turn stays open |
| `incomplete_fallback_ms` | `2000` | Wait after an incomplete sentence |
| `max_delay_ms` | `2000` | Longest wait |
| `max_turn_duration_ms` | `60000` | Longest turn, counted from the caller's first speech. It still ends if background noise never lets the line go quiet |
| `early_analysis_ms` | `0` (off) | Quiet time before asking the model early. On a yes, STT is flushed during the pause, so the turn can end as soon as VAD confirms it. Try `96`. Adds STT flushes, and answers callers who pause while explaining too soon more often |
| `semantic_endpointing_enabled` | `true` | Also check whether the words form a finished thought |

## Use as an interaction policy

`SmartTurnInteractionPolicy` makes the same decision from the session's policy seam. Do not register `PipecatEOSPlugin` with it.

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { SmartTurnInteractionPolicy } from '@kuralle-syrinx/pipecat-smart-turn';

export const session = new VoiceAgentSession({
  plugins: { stt: {}, vad: {}, bridge: {}, tts: {} },
  interactionPolicy: new SmartTurnInteractionPolicy(),
});
```

## Use on Workers

Import the plugin from the `/eos` subpath, which has no Node.js dependency. Pass an object that implements `SmartTurnPredictor`:

```ts
import { PipecatEOSPlugin } from '@kuralle-syrinx/pipecat-smart-turn/eos';

type Predictor = ConstructorParameters<typeof PipecatEOSPlugin>[0];

export const createEos = (predictor: Predictor) => new PipecatEOSPlugin(predictor);
```

The reference Worker in `@kuralle-syrinx/server-workers` has a predictor that calls Workers AI.

## Model license

The bundled model comes from [Pipecat](https://github.com/pipecat-ai/pipecat), under the BSD 2-Clause License.

## Documentation

- [Build a voice agent](https://syrinx.asyncdot.com/guides/building-a-voice-agent/)
- [Providers](https://syrinx.asyncdot.com/providers/overview/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/pipecat-smart-turn)

## License

MIT
