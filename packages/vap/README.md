# @kuralle-syrinx/vap

Voice activity projection (VAP) for [Syrinx](https://github.com/kuralle/syrinx) voice agents. A VAP model predicts who will speak next, so the agent can take its turn, wait or make a short sound such as "mm-hm".

This package is experimental. It contains the policy and the code that runs a model, but **no model weights**.

## Install

```bash
npm install @kuralle-syrinx/vap @kuralle-syrinx/core
```

## Use

```ts
import { VoiceAgentSession } from '@kuralle-syrinx/core';
import { StubVapPredictor, VapInteractionPolicy } from '@kuralle-syrinx/vap';

export const session = new VoiceAgentSession({
  plugins: { stt: {}, bridge: {}, tts: {} },
  interactionPolicy: new VapInteractionPolicy({ predictor: new StubVapPredictor() }),
});
```

`StubVapPredictor` returns fixed values. Use it to test your wiring, not to serve callers.

## Predictors

| Class | Import path | Runtime | Engine |
|---|---|---|---|
| `StubVapPredictor` | `@kuralle-syrinx/vap` | Any | None |
| `LocalVapPredictor` | `@kuralle-syrinx/vap` | Node.js | `onnxruntime-node` |
| `WorkersVapPredictor` | `@kuralle-syrinx/vap/workers` | Cloudflare Workers | `onnxruntime-web` |

## Build a model for Node.js

`LocalVapPredictor` reads a DualTurn model bundle. The repository has a script that builds one on [Modal](https://modal.com):

```bash
modal run scripts/modal/export_dualturn_bundle.py
```

The script saves the bundle in the Modal volume `syrinx-vap-models`. Download it, then set `bundle_path` in the predictor's configuration.

The bundle includes a component under CC-BY-4.0, which requires attribution. Keep its `NOTICE.md`.

## Options

| Option | Meaning |
|---|---|
| `predictor` | Required. The model runner |
| `thresholds` | Probabilities that trigger each action |
| `fuseTranscript` | Also use the transcript to decide |

The policy reads audio, so it turns off μ-law and A-law passthrough.

## Documentation

- [How Syrinx works](https://syrinx.asyncdot.com/concepts/overview/)
- [Providers](https://syrinx.asyncdot.com/providers/overview/)
- [Source code](https://github.com/kuralle/syrinx/tree/main/packages/vap)

## License

MIT
