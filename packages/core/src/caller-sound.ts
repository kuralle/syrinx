export class CallerSound {
  private contextId: string | null = null;
  private earlierMs = 0;
  private startedAtMs = 0;
  private heardUntilMs = 0;
  private measured = false;

  start(contextId: string, nowMs: number): void {
    const sameTurn = this.contextId === contextId;
    this.earlierMs = sameTurn ? this.lengthMs(contextId) : 0;
    this.measured = this.earlierMs > 0 && this.measured;
    this.contextId = contextId;
    this.startedAtMs = nowMs;
    this.heardUntilMs = nowMs;
  }

  hear(contextId: string, nowMs: number): void {
    if (this.contextId !== contextId) this.start(contextId, nowMs);
    this.measured = true;
    this.heardUntilMs = nowMs;
  }

  stop(contextId: string, nowMs: number): void {
    if (this.contextId === contextId && !this.measured) this.heardUntilMs = nowMs;
  }

  endTurn(): void {
    this.earlierMs = 0;
    this.startedAtMs = this.heardUntilMs;
  }

  lengthMs(contextId: string): number {
    return this.contextId === contextId ? this.earlierMs + this.heardUntilMs - this.startedAtMs : 0;
  }

  isMeasured(contextId: string): boolean {
    return this.contextId === contextId && this.measured;
  }
}
