import { encodeBase64 } from "@kuralle-syrinx/core";
import type { SmartTurnPredictor } from "@kuralle-syrinx/pipecat-smart-turn/eos";
import type { PluginConfig } from "@kuralle-syrinx/core";

export interface Ai {
  run(model: string, input: unknown): Promise<{
    is_complete?: boolean;
    probability?: number;
  }>;
}

const MODEL_ID = "@cf/pipecat-ai/smart-turn-v2";

export class WorkersAiSmartTurnPredictor implements SmartTurnPredictor {
  constructor(private readonly ai: Ai) {}

  async initialize(_config: PluginConfig): Promise<void> {
  }

  async predict(audio: Float32Array): Promise<number> {
    const base64 = encodeBase64(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength));
    const result = await this.ai.run(MODEL_ID, { audio: base64, dtype: "float32" });
    return typeof result.probability === "number" ? result.probability : 0;
  }

  async close(): Promise<void> {
  }
}
