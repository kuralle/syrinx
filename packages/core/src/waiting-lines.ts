import type { Scheduler } from "./scheduler.js";

export interface WaitingInfo {
  readonly toolName: string;
  readonly waitedMs: number;
  readonly saidBefore: number;
}

export interface WaitingLinesConfig {
  readonly afterMs: number;
  readonly everyMs?: number;
  readonly say: (info: WaitingInfo) => string | undefined;
}

interface Wait {
  readonly contextId: string;
  toolName: string;
  readonly startedAtMs: number;
  saidBefore: number;
}

const WAITING_TIMER = "voice.waiting_line";

export class WaitingLines {
  private wait: Wait | null = null;
  private quietSinceMs = 0;

  constructor(
    private readonly config: WaitingLinesConfig,
    private readonly deps: {
      readonly scheduler: Scheduler;
      readonly isCallerSpeaking: () => boolean;
      readonly speak: (contextId: string, text: string) => void;
      readonly onError: (contextId: string, cause: unknown) => void;
    },
  ) {}

  start(contextId: string, toolName: string): void {
    if (this.wait?.contextId === contextId) this.wait.toolName = toolName;
    else {
      const nowMs = Date.now();
      this.wait = { contextId, toolName, startedAtMs: nowMs, saidBefore: 0 };
      this.noteSoundUntil(nowMs);
    }
    this.wakeAfterQuiet();
  }

  stop(contextId: string): void {
    if (this.wait?.contextId === contextId) this.dispose();
  }

  dispose(): void {
    this.deps.scheduler.cancel(WAITING_TIMER);
  }

  noteSoundUntil(endMs: number): void {
    this.quietSinceMs = Math.max(this.quietSinceMs, endMs);
  }

  private wakeAfterQuiet(): void {
    if (!this.wait) return;
    const quietMs = this.wait.saidBefore ? (this.config.everyMs ?? this.config.afterMs) : this.config.afterMs;
    this.deps.scheduler.schedule(WAITING_TIMER, Math.max(0, this.quietSinceMs + quietMs - Date.now()), () =>
      this.speakIfQuiet(quietMs),
    );
  }

  private speakIfQuiet(quietMs: number): void {
    const { wait } = this;
    if (!wait) return;
    const nowMs = Date.now();
    if (this.deps.isCallerSpeaking()) this.noteSoundUntil(nowMs);
    if (nowMs >= this.quietSinceMs + quietMs) {
      this.speak(wait, nowMs);
      this.noteSoundUntil(nowMs);
    }
    this.wakeAfterQuiet();
  }

  private speak(wait: Wait, nowMs: number): void {
    const { contextId, toolName, startedAtMs, saidBefore } = wait;
    try {
      const text = this.config.say({ toolName, waitedMs: nowMs - startedAtMs, saidBefore });
      if (!text) return;
      wait.saidBefore += 1;
      this.deps.speak(contextId, text);
    } catch (cause) {
      this.wait = null;
      this.deps.onError(contextId, cause);
    }
  }
}
