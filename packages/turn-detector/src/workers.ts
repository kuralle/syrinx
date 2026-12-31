/// <reference path="../wasm.d.ts" />
import type {} from "./webassembly.js";
import turnModelWasm from "../wasm/turn_model.wasm";
import { TurnDetectorPlugin as TurnPlugin } from "./eos-plugin.js";
import { TurnDetectorInteractionPolicy as TurnPolicy } from "./interaction-policy.js";
import type { ScoreWords } from "./semantic-completeness.js";
import type { OpenTurnModel } from "./turn-model.js";
import { sharedTurnModel } from "./wasm-turn-model.js";

export * from "./exports.js";

export const openTurnModel = sharedTurnModel(() => turnModelWasm);

export class TurnDetectorPlugin extends TurnPlugin {
  constructor(openModel: OpenTurnModel = openTurnModel, scoreWords?: ScoreWords) {
    super(openModel, scoreWords);
  }
}

export class TurnDetectorInteractionPolicy extends TurnPolicy {
  constructor(openModel: OpenTurnModel = openTurnModel, scoreWords?: ScoreWords) {
    super(openModel, scoreWords);
  }
}
