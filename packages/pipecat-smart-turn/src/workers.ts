/// <reference path="../wasm.d.ts" />
import type {} from "./webassembly.js";
import turnModelWasm from "../wasm/turn_model.wasm";
import { PipecatEOSPlugin as TurnPlugin } from "./eos-plugin.js";
import { SmartTurnInteractionPolicy as TurnPolicy } from "./interaction-policy.js";
import type { OpenTurnModel } from "./turn-model.js";
import { sharedTurnModel } from "./wasm-turn-model.js";

export * from "./exports.js";

export const openTurnModel = sharedTurnModel(() => turnModelWasm);

export class PipecatEOSPlugin extends TurnPlugin {
  constructor(openModel: OpenTurnModel = openTurnModel) {
    super(openModel);
  }
}

export class SmartTurnInteractionPolicy extends TurnPolicy {
  constructor(openModel: OpenTurnModel = openTurnModel) {
    super(openModel);
  }
}
