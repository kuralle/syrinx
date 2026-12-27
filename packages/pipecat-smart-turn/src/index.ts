import type {} from "./webassembly.js";
import { readFileSync } from "node:fs";
import { PipecatEOSPlugin as TurnPlugin } from "./eos-plugin.js";
import { SmartTurnInteractionPolicy as TurnPolicy } from "./interaction-policy.js";
import type { OpenTurnModel } from "./turn-model.js";
import { sharedTurnModel } from "./wasm-turn-model.js";

export * from "./exports.js";

type WasmRuntime = {
  readonly WebAssembly: { readonly Module: new (bytes: Uint8Array) => WebAssembly.Module };
};

export const openTurnModel = sharedTurnModel(() => {
  const { WebAssembly: runtime } = globalThis as unknown as WasmRuntime;
  return new runtime.Module(readFileSync(new URL("../wasm/turn_model.wasm", import.meta.url)));
});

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
