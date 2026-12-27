export type ScheduledCallback = () => void | Promise<void>;

export interface Scheduler {
  schedule(key: string, delayMs: number, cb: ScheduledCallback): void;
  cancel(key: string): void;
}

export class TimerScheduler implements Scheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  schedule(key: string, delayMs: number, cb: ScheduledCallback): void {
    this.cancel(key);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void cb();
    }, Math.max(0, delayMs));
    this.timers.set(key, timer);
  }

  cancel(key: string): void {
    const timer = this.timers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(key);
  }
}

export class DeadlineTimer {
  private deadlineMs = 0;
  private wakeAtMs: number | null = null;

  constructor(
    private readonly scheduler: Scheduler,
    private readonly key: string,
    private readonly now: () => number,
    private readonly onExpire: () => void,
  ) {}

  arm(delayMs: number): void {
    const nowMs = this.now();
    this.deadlineMs = nowMs + delayMs;
    if (this.wakeAtMs !== null && this.wakeAtMs <= this.deadlineMs) return;
    this.wake(nowMs, delayMs);
  }

  postpone(delayMs: number): void {
    if (this.wakeAtMs === null) return;
    this.deadlineMs = Math.max(this.deadlineMs, this.now() + delayMs);
  }

  clear(): void {
    if (this.wakeAtMs === null) return;
    this.scheduler.cancel(this.key);
    this.wakeAtMs = null;
  }

  private wake(nowMs: number, delayMs: number): void {
    const wakeAtMs = nowMs + delayMs;
    this.wakeAtMs = wakeAtMs;
    this.scheduler.schedule(this.key, delayMs, () => {
      this.wakeAtMs = null;
      const current = Math.max(this.now(), wakeAtMs);
      if (current < this.deadlineMs) {
        this.wake(current, this.deadlineMs - current);
        return;
      }
      this.onExpire();
    });
  }
}
