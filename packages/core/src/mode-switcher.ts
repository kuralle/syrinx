import type { PipelineBus } from "./pipeline-bus.js";
import { Route } from "./pipeline-bus.js";
import type {
  ModeSwitchRequestedPacket,
  ModeSwitchCompletedPacket,
} from "./packets.js";
import { runInitChain, type InitStep as InitStepType } from "./init-chain.js";

export interface ModeSwitchHandlers {
  textToAudioSteps: InitStepType[];
  audioToTextCleanups: Array<() => Promise<void>>;
}

export class ModeSwitcher {
  private currentMode: "text" | "audio";
  private readonly bus: PipelineBus;
  private handlers: ModeSwitchHandlers | null = null;
  private pending: Promise<void> = Promise.resolve();

  constructor(bus: PipelineBus, initialMode: "text" | "audio" = "audio") {
    this.bus = bus;
    this.currentMode = initialMode;
  }

  register(handlers: ModeSwitchHandlers): void {
    this.handlers = handlers;
  }

  get mode(): "text" | "audio" {
    return this.currentMode;
  }

  handleSwitchRequested(pkt: ModeSwitchRequestedPacket): Promise<void> {
    const applied = this.pending.then(() => this.applySwitch(pkt));
    this.pending = applied.catch(() => undefined);
    return applied;
  }

  private async applySwitch(pkt: ModeSwitchRequestedPacket): Promise<void> {
    if (pkt.mode === this.currentMode) return;
    if (!this.handlers) return;

    if (pkt.mode === "audio") {
      await this.switchToAudio(pkt.contextId);
    } else {
      await this.switchToText(pkt.contextId);
    }
  }

  private async switchToAudio(contextId: string): Promise<void> {
    if (!this.handlers) return;

    await runInitChain(this.bus, this.handlers.textToAudioSteps);
    this.currentMode = "audio";

    const completed: ModeSwitchCompletedPacket = {
      kind: "mode.switch_completed",
      contextId,
      timestampMs: Date.now(),
      mode: "audio",
    };
    this.bus.push(Route.Main, completed);
  }

  private async switchToText(contextId: string): Promise<void> {
    this.currentMode = "text";

    const completed: ModeSwitchCompletedPacket = {
      kind: "mode.switch_completed",
      contextId,
      timestampMs: Date.now(),
      mode: "text",
    };
    this.bus.push(Route.Main, completed);

    if (this.handlers?.audioToTextCleanups) {
      void Promise.allSettled(
        this.handlers.audioToTextCleanups.map((fn) => fn()),
      );
    }
  }
}
