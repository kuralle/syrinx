import { RingBuffer } from "@kuralle-syrinx/core";

export interface PacedPlayoutFrame {
  readonly send: () => void | boolean;
  readonly afterSend?: () => void;
  readonly contextId?: string;
  readonly interruptible?: boolean;
}

interface QueuedPlayoutFrame extends PacedPlayoutFrame {
  readonly durationMs: number;
}

const DEADLINE_MISS_TOLERANCE_MS = 5;

export class PacedPlayoutQueue {
  private readonly frames = new RingBuffer<QueuedPlayoutFrame>(Infinity);
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pumping = false;
  private queuedDurationMs = 0;
  private closed = false;
  private nextDeadlineMs = 0;

  constructor(
    private readonly frameDurationMs: number,
    private readonly maxQueuedDurationMs: number,
    private readonly onOverflow: (discardedDurationMs: number) => void,
    private readonly onSendFailure: (discardedDurationMs: number) => void = () => undefined,
    private readonly onDeadlineMiss: (lateMs: number) => void = () => undefined,
    private readonly onFramePlayed: (contextId: string | undefined, durationMs: number) => void = () => undefined,
  ) {}

  get idle(): boolean {
    return this.frames.length === 0 && this.timer === null && !this.pumping;
  }

  enqueue(frames: readonly PacedPlayoutFrame[]): boolean {
    if (this.closed || frames.length === 0) return !this.closed;
    const additionalDurationMs = frames.length * this.frameDurationMs;
    if (this.queuedDurationMs + additionalDurationMs > this.maxQueuedDurationMs) {
      const roomMs = Math.max(0, this.maxQueuedDurationMs - this.queuedDurationMs);
      const acceptCount = Math.min(frames.length, Math.floor(roomMs / this.frameDurationMs));
      const accepted = frames.slice(0, acceptCount);
      const droppedDurationMs = (frames.length - acceptCount) * this.frameDurationMs;
      this.append(accepted);
      this.queuedDurationMs += acceptCount * this.frameDurationMs;
      this.onOverflow(droppedDurationMs);
      this.maybePump();
      return false;
    }
    this.append(frames);
    this.queuedDurationMs += additionalDurationMs;
    this.maybePump();
    return true;
  }

  enqueueControl(send: () => void | boolean, opts?: { uninterruptible?: boolean }): void {
    if (this.closed) return;
    if (this.idle) {
      send();
      return;
    }
    this.frames.push({ send, durationMs: 0, interruptible: opts?.uninterruptible ? false : undefined });
    this.maybePump();
  }

  clear(): number {
    const removedAudioDurationMs = this.queuedDurationMs;
    this.frames.clear();
    this.queuedDurationMs = 0;
    this.nextDeadlineMs = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return removedAudioDurationMs;
  }

  clearInterruptible(): number {
    const retained: QueuedPlayoutFrame[] = [];
    let removedAudioDurationMs = 0;
    for (const frame of this.frames.toArray()) {
      if (frame.interruptible === false) {
        retained.push(frame);
      } else {
        removedAudioDurationMs += frame.durationMs;
      }
    }
    this.frames.clear();
    for (const frame of retained) this.frames.push(frame);
    this.queuedDurationMs = retained.reduce((sum, frame) => sum + frame.durationMs, 0);
    this.nextDeadlineMs = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.frames.length > 0) this.maybePump();
    return removedAudioDurationMs;
  }

  close(): void {
    this.closed = true;
    this.clear();
  }

  private append(frames: readonly PacedPlayoutFrame[]): void {
    for (const frame of frames) this.frames.push({ ...frame, durationMs: this.frameDurationMs });
  }

  private maybePump(): void {
    if (this.pumping || this.timer || this.frames.length === 0) return;
    this.pump();
  }

  private pump(): void {
    if (this.closed) return;
    this.timer = null;
    const frame = this.frames.shift();
    if (!frame) return;
    this.pumping = true;
    const now = Date.now();

    if (this.nextDeadlineMs === 0) {
      this.nextDeadlineMs = now;
    } else if (now - this.nextDeadlineMs > DEADLINE_MISS_TOLERANCE_MS) {
      this.onDeadlineMiss(now - this.nextDeadlineMs);
    }

    this.queuedDurationMs = Math.max(0, this.queuedDurationMs - frame.durationMs);
    const sent = frame.send();
    if (sent === false) {
      const discardedDurationMs = frame.durationMs + this.clear();
      this.pumping = false;
      this.onSendFailure(discardedDurationMs);
      return;
    }
    frame.afterSend?.();
    if (frame.durationMs > 0) this.onFramePlayed(frame.contextId, frame.durationMs);
    this.pumping = false;
    if (this.frames.length > 0) {
      this.nextDeadlineMs += frame.durationMs;
      const delay = Math.max(0, this.nextDeadlineMs - Date.now());
      this.timer = setTimeout(() => this.pump(), delay);
    } else {
      this.nextDeadlineMs = 0;
    }
  }
}
