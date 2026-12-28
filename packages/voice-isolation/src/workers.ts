/// <reference path="../wasm.d.ts" />
import type {} from "./webassembly.js";
import voiceIsolationWasm from "../wasm/voice_isolation.wasm";
import { VoiceIsolationProcessor, sharedIsolationModel } from "./voice-isolation.js";

const openModel = sharedIsolationModel(() => voiceIsolationWasm);

export class VoiceIsolation extends VoiceIsolationProcessor {
  constructor() {
    super(openModel());
  }
}
