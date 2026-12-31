import { TimerScheduler, type Scheduler } from "./scheduler.js";

export class TtsPlayoutClock {
  private readonly active = new Set<string>();
  private readonly playoutEndMs = new Map<string, number>();
  private readonly releaseTimers = new Set<string>();
  private readonly realPlayoutContexts = new Set<string>();
  private readonly fullySynthesized = new Set<string>();

  constructor(private readonly scheduler: Scheduler = new TimerScheduler()) {}

  noteAudio(contextId: string, audioDurationMs: number, nowMs: number): void {
    this.cancelRelease(contextId);
    this.fullySynthesized.delete(contextId);
    this.active.add(contextId);
    const base = Math.max(nowMs, this.playoutEndMs.get(contextId) ?? nowMs);
    this.playoutEndMs.set(contextId, base + audioDurationMs);
  }

  scheduleRelease(contextId: string, nowMs: number): void {
    this.fullySynthesized.add(contextId);
    const playoutEndMs = this.playoutEndMs.get(contextId);
    const remainingMs = playoutEndMs === undefined ? 0 : playoutEndMs - nowMs;
    if (remainingMs <= 0) {
      this.release(contextId);
      return;
    }
    this.cancelRelease(contextId);
    this.releaseTimers.add(contextId);
    this.scheduler.schedule(releaseKey(contextId), remainingMs, () => {
      this.releaseTimers.delete(contextId);
      if (this.realPlayoutContexts.has(contextId)) return;
      this.release(contextId);
    });
  }

  noteProgress(contextId: string, complete: boolean): void {
    this.realPlayoutContexts.add(contextId);
    if (complete) this.release(contextId);
  }

  release(contextId: string): void {
    this.cancelRelease(contextId);
    this.active.delete(contextId);
    this.playoutEndMs.delete(contextId);
    this.realPlayoutContexts.delete(contextId);
    this.fullySynthesized.delete(contextId);
  }

  isActive(contextId: string): boolean {
    return this.active.has(contextId);
  }

  activeContexts(): string[] {
    return [...this.active];
  }

  playoutEnd(contextId: string): number | undefined {
    return this.playoutEndMs.get(contextId);
  }

  remainingMs(contextId: string, nowMs: number): number {
    if (!this.active.has(contextId)) return 0;
    if (!this.fullySynthesized.has(contextId)) return Infinity;
    return Math.max(0, (this.playoutEndMs.get(contextId) ?? nowMs) - nowMs);
  }

  latestActive(): string {
    let latest = "";
    for (const contextId of this.active) latest = contextId;
    return latest;
  }

  clear(): void {
    for (const contextId of [...this.releaseTimers]) this.cancelRelease(contextId);
    this.active.clear();
    this.playoutEndMs.clear();
    this.realPlayoutContexts.clear();
    this.fullySynthesized.clear();
  }

  private cancelRelease(contextId: string): void {
    if (!this.releaseTimers.has(contextId)) return;
    this.scheduler.cancel(releaseKey(contextId));
    this.releaseTimers.delete(contextId);
  }
}

function releaseKey(contextId: string): string {
  return `voice.tts_playout.release:${contextId}`;
}
