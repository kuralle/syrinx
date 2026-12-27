import type { PipelineBus } from "./pipeline-bus.js";
import { Route } from "./pipeline-bus.js";
import type {
  StartIdleTimeoutPacket,
  StopIdleTimeoutPacket,
  InjectMessagePacket,
  DisconnectRequestedPacket,
} from "./packets.js";
import { DeadlineTimer, TimerScheduler, type Scheduler } from "./scheduler.js";

export interface IdleTimeoutConfig {
  durationMs: number;
  maxConsecutive: number;
  escalationMessages: string[];
  disconnectAfterMax: boolean;
}

export const DEFAULT_IDLE_TIMEOUT_CONFIG: IdleTimeoutConfig = {
  durationMs: 15_000,
  maxConsecutive: 3,
  escalationMessages: ["Are you still there?", "I'll end this call soon."],
  disconnectAfterMax: true,
};

export class IdleTimeoutManager {
  private readonly timer: DeadlineTimer;
  private count = 0;
  private disposed = false;
  private readonly config: IdleTimeoutConfig;
  private readonly bus: PipelineBus;
  private currentContextId: string;

  constructor(
    bus: PipelineBus,
    config?: Partial<IdleTimeoutConfig>,
    scheduler?: Scheduler,
    now: () => number = () => Date.now(),
  ) {
    this.bus = bus;
    this.config = { ...DEFAULT_IDLE_TIMEOUT_CONFIG, ...config };
    this.currentContextId = "";
    this.timer = new DeadlineTimer(scheduler ?? new TimerScheduler(), "voice.idle_timeout", now, () =>
      this.onTimeout(),
    );
  }

  setContextId(id: string): void {
    this.currentContextId = id;
  }

  start(): void {
    this.timer.clear();
    if (this.disposed || this.config.durationMs <= 0) return;
    this.timer.arm(this.config.durationMs);
  }

  stop(resetCount: boolean): void {
    this.timer.clear();
    if (resetCount) {
      this.count = 0;
    }
  }

  extend(ms: number): void {
    if (this.disposed || this.config.durationMs <= 0) {
      this.timer.clear();
      return;
    }
    this.timer.arm(this.config.durationMs + ms);
  }

  noteCallerWords(): void {
    this.timer.postpone(this.config.durationMs);
  }

  dispose(): void {
    this.disposed = true;
    this.timer.clear();
  }

  private ensureContextId(): string {
    if (this.currentContextId === "") {
      this.currentContextId = `idle-${String(Date.now())}`;
    }
    return this.currentContextId;
  }

  private onTimeout(): void {
    if (this.disposed) return;
    this.count++;
    const contextId = this.ensureContextId();

    if (
      this.config.maxConsecutive > 0 &&
      this.count >= this.config.maxConsecutive &&
      this.config.disconnectAfterMax
    ) {
      const disconnect: DisconnectRequestedPacket = {
        kind: "session.disconnect",
        contextId,
        timestampMs: Date.now(),
        reason: `idle_timeout: ${this.count} consecutive`,
      };
      this.bus.push(Route.Critical, disconnect);
      return;
    }

    const msgIdx = Math.min(
      this.count - 1,
      this.config.escalationMessages.length - 1,
    );
    const message = this.config.escalationMessages[msgIdx];
    if (message) {
      const inject: InjectMessagePacket = {
        kind: "inject.message",
        contextId,
        timestampMs: Date.now(),
        text: message,
      };
      this.bus.push(Route.Main, inject);
    }

    this.start();
  }

  handleStart(pkt: StartIdleTimeoutPacket): void {
    if (pkt.contextId) this.setContextId(pkt.contextId);
    this.start();
  }

  handleStop(pkt: StopIdleTimeoutPacket): void {
    this.stop(pkt.resetCount);
  }
}
