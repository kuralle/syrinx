import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PacedPlayoutQueue, type PacedPlayoutFrame } from "./paced-playout.js";

function makeFrame(onSend?: () => void): PacedPlayoutFrame {
  return { send: () => { onSend?.(); } };
}

describe("PacedPlayoutQueue — drift-corrected scheduling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drift-locked cadence: second frame fires at T+FRAME_MS despite slow first send", () => {
    vi.setSystemTime(0);
    const FRAME_MS = 20;
    const sendTimes: number[] = [];

    const queue = new PacedPlayoutQueue(FRAME_MS, 10_000, () => {});

    queue.enqueue([
      {
        send: () => {
          sendTimes.push(Date.now());
          vi.setSystemTime(8);
        },
      },
      { send: () => { sendTimes.push(Date.now()); } },
    ]);

    vi.advanceTimersByTime(20);

    expect(sendTimes).toHaveLength(2);
    expect(sendTimes[0]).toBe(0);
    expect(sendTimes[1]).toBe(20);
  });

  it("fires onDeadlineMiss with correct lateMs when pump wakes up past tolerance", () => {
    vi.setSystemTime(0);
    const FRAME_MS = 20;
    const misses: number[] = [];

    const queue = new PacedPlayoutQueue(
      FRAME_MS,
      10_000,
      () => {},
      () => {},
      (lateMs) => misses.push(lateMs),
    );

    queue.enqueue([
      {
        send: () => {
          vi.setSystemTime(30);
        },
      },
      makeFrame(),
    ]);

    vi.advanceTimersByTime(1);

    expect(misses).toHaveLength(1);
    expect(misses[0]).toBe(10);
  });

  it("does NOT fire onDeadlineMiss when pump fires on time (within tolerance)", () => {
    vi.setSystemTime(0);
    const FRAME_MS = 20;
    const misses: number[] = [];

    const queue = new PacedPlayoutQueue(
      FRAME_MS,
      10_000,
      () => {},
      () => {},
      (lateMs) => misses.push(lateMs),
    );

    queue.enqueue([makeFrame(), makeFrame(), makeFrame()]);

    vi.advanceTimersByTime(FRAME_MS);
    vi.advanceTimersByTime(FRAME_MS);

    expect(misses).toHaveLength(0);
  });

  it("resets deadline tracking after clear() so next burst starts fresh with no spurious misses", () => {
    vi.setSystemTime(0);
    const FRAME_MS = 20;
    const misses: number[] = [];

    const queue = new PacedPlayoutQueue(
      FRAME_MS,
      10_000,
      () => {},
      () => {},
      (lateMs) => misses.push(lateMs),
    );

    queue.enqueue([makeFrame(), makeFrame()]);
    vi.advanceTimersByTime(FRAME_MS);
    queue.clear();

    vi.advanceTimersByTime(5_000);

    queue.enqueue([makeFrame(), makeFrame()]);

    vi.advanceTimersByTime(FRAME_MS);

    expect(misses).toHaveLength(0);
  });

  it("re-baselines after a natural drain (no clear) so an inter-sentence gap is not a false miss", () => {
    vi.setSystemTime(0);
    const FRAME_MS = 20;
    const misses: number[] = [];

    const queue = new PacedPlayoutQueue(
      FRAME_MS,
      10_000,
      () => {},
      () => {},
      (lateMs) => misses.push(lateMs),
    );

    queue.enqueue([makeFrame(), makeFrame()]);
    vi.advanceTimersByTime(FRAME_MS);

    vi.advanceTimersByTime(2_000);

    queue.enqueue([makeFrame(), makeFrame()]);
    vi.advanceTimersByTime(FRAME_MS);

    expect(misses).toHaveLength(0);
  });

  it("does not advance the playout deadline by frameDurationMs after a 0 ms control frame", () => {
    const FRAME_MS = 20;
    let sends = 0;
    const misses: number[] = [];

    const queue = new PacedPlayoutQueue(
      FRAME_MS,
      10_000,
      () => {},
      () => {},
      (lateMs) => misses.push(lateMs),
    );

    queue.enqueue([{ send: () => { sends += 1; } }]);
    expect(sends).toBe(1);
    queue.enqueueControl(() => { sends += 1; });
    queue.enqueue([{ send: () => { sends += 1; } }]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(sends).toBe(3);
    vi.advanceTimersByTime(FRAME_MS);
    expect(sends).toBe(3);
    expect(misses).toHaveLength(0);
  });

  it("clearInterruptible drops audio but retains an uninterruptible control frame", () => {
    const FRAME_MS = 20;
    const sends: string[] = [];
    const queue = new PacedPlayoutQueue(FRAME_MS, 10_000, () => {});

    queue.enqueue([
      { send: () => { sends.push("a1"); } },
      { send: () => { sends.push("a2"); } },
      { send: () => { sends.push("a3"); } },
    ]);
    expect(sends).toEqual(["a1"]);

    queue.enqueueControl(() => { sends.push("ctrl"); }, { uninterruptible: true });

    const discarded = queue.clearInterruptible();

    expect(discarded).toBe(2 * FRAME_MS);
    expect(sends).toEqual(["a1", "ctrl"]);

    vi.advanceTimersByTime(FRAME_MS * 5);
    expect(sends).toEqual(["a1", "ctrl"]);
  });

  it("clearInterruptible never replays dropped audio frames", () => {
    const FRAME_MS = 20;
    const sends: string[] = [];
    const queue = new PacedPlayoutQueue(FRAME_MS, 10_000, () => {});
    queue.enqueue([
      { send: () => { sends.push("a1"); } },
      { send: () => { sends.push("a2"); } },
      { send: () => { sends.push("a3"); } },
    ]);
    queue.clearInterruptible();
    vi.advanceTimersByTime(FRAME_MS * 5);
    expect(sends).toEqual(["a1"]);
  });

  it("clearInterruptible drops unmarked control frames (back-compat with clear)", () => {
    const FRAME_MS = 20;
    const sends: string[] = [];
    const queue = new PacedPlayoutQueue(FRAME_MS, 10_000, () => {});
    queue.enqueue([
      { send: () => { sends.push("a1"); } },
      { send: () => { sends.push("a2"); } },
    ]);
    queue.enqueueControl(() => { sends.push("ctrl"); });
    queue.clearInterruptible();
    vi.advanceTimersByTime(FRAME_MS * 5);
    expect(sends).toEqual(["a1"]);
  });
});
