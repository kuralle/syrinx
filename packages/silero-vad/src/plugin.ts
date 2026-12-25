import type {} from "./webassembly.js";
import {
  ErrorCategory,
  Route,
  isRecoverable,
  type PipelineBus,
  type PluginConfig,
  type VoiceErrorPacket,
  type VoicePlugin,
} from "@kuralle-syrinx/core";
import { SileroVadKernel } from "./kernel.js";
import { Pcm16WindowBuffer, SileroVadStateMachine, readVadTuning, windowRms } from "./vad-state-machine.js";

const SAMPLE_RATE_HZ = 16000;

interface ActiveSession {
  readonly bus: PipelineBus;
  readonly kernel: SileroVadKernel;
  readonly machine: SileroVadStateMachine;
  readonly unsubscribe: () => void;
}

export class SileroVADPlugin implements VoicePlugin {
  private readonly windows = new Pcm16WindowBuffer();
  private active: ActiveSession | null = null;

  constructor(private readonly loadModule: () => WebAssembly.Module) {}

  async initialize(bus: PipelineBus, config: PluginConfig): Promise<void> {
    assertSampleRate(config);
    const tuning = readVadTuning(config);
    const kernel = new SileroVadKernel(
      (config["wasm_module"] as WebAssembly.Module | undefined) ?? this.loadModule(),
    );
    await this.close();
    this.active = {
      bus,
      kernel,
      machine: new SileroVadStateMachine(bus, tuning, () => kernel.reset()),
      unsubscribe: bus.on("vad.audio", (pkt) => this.observe(pkt.audio, pkt.contextId)),
    };
  }

  async processAudio(audio: Uint8Array, contextId: string): Promise<void> {
    this.observe(audio, contextId);
  }

  async close(): Promise<void> {
    this.active?.unsubscribe();
    this.active = null;
    this.windows.clear();
  }

  private observe(audio: Uint8Array, contextId: string): void {
    if (!this.active) return;
    const { bus, kernel, machine } = this.active;
    if (audio.byteLength % 2 !== 0) {
      bus.push(Route.Critical, oddByteLengthError(contextId));
      return;
    }
    this.windows.push(audio);
    for (let window = this.windows.next(); window; window = this.windows.next()) {
      machine.observe(kernel.processFloat32(window), contextId, windowRms(window));
    }
  }
}

function oddByteLengthError(contextId: string): VoiceErrorPacket {
  return {
    kind: "vad.error",
    contextId,
    timestampMs: Date.now(),
    component: "vad",
    category: ErrorCategory.InvalidInput,
    cause: new Error("VAD audio must be 16-bit PCM with even byte length"),
    isRecoverable: isRecoverable(ErrorCategory.InvalidInput),
  };
}

function assertSampleRate(config: PluginConfig): void {
  const value = config["sample_rate"];
  if (typeof value === "number" && Number.isFinite(value) && value !== SAMPLE_RATE_HZ) {
    throw new Error(`SileroVADPlugin requires 16 kHz PCM input, got ${String(value)} Hz`);
  }
}
