import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PacedPlayoutQueue, type PacedPlayoutFrame } from "./paced-playout.js";

const FRAME_MS = 20;

function createPlayout() {
  const sends: string[] = [];
  const misses: number[] = [];
  const queue = new PacedPlayoutQueue(FRAME_MS, 10_000, () => {}, () => {}, (lateMs) => misses.push(lateMs));
  const frame = (name: string): PacedPlayoutFrame => ({ send: () => void sends.push(name) });
  return { queue, sends, misses, frame };
}

describe("PacedPlayoutQueue — drift-corrected scheduling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drift-locked cadence: second frame fires at T+FRAME_MS despite slow first send", () => {
    const { queue } = createPlayout();
    const sendTimes: number[] = [];
    const slowSend = (): void => {
      sendTimes.push(Date.now());
      vi.setSystemTime(8);
    };
    queue.enqueue([{ send: slowSend }, { send: () => void sendTimes.push(Date.now()) }]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(sendTimes).toEqual([0, 20]);
  });

  it("fires onDeadlineMiss with correct lateMs when pump wakes up past tolerance", () => {
    const { queue, misses, frame } = createPlayout();
    queue.enqueue([{ send: () => void vi.setSystemTime(30) }, frame("a2")]);
    vi.advanceTimersByTime(1);
    expect(misses).toEqual([10]);
  });

  it.each<[string, (queue: PacedPlayoutQueue, burst: PacedPlayoutFrame[]) => void]>([
    ["while every frame goes out on time", () => undefined],
    ["when a new burst follows clear()", (queue, burst) => {
      queue.clear();
      vi.advanceTimersByTime(5_000);
      queue.enqueue(burst);
    }],
    ["when a new sentence follows a natural drain", (queue, burst) => {
      vi.advanceTimersByTime(2_000);
      queue.enqueue(burst);
    }],
  ])("does NOT fire onDeadlineMiss %s", (_case, act) => {
    const { queue, misses, frame } = createPlayout();
    queue.enqueue([frame("a1"), frame("a2"), frame("a3")]);
    vi.advanceTimersByTime(FRAME_MS);
    act(queue, [frame("b1"), frame("b2")]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(misses).toEqual([]);
  });

  it("does not advance the playout deadline by frameDurationMs after a 0 ms control frame", () => {
    const { queue, sends, misses, frame } = createPlayout();
    queue.enqueue([frame("a1")]);
    expect(sends).toEqual(["a1"]);
    queue.enqueueControl(() => void sends.push("ctrl"));
    queue.enqueue([frame("a2")]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(sends).toEqual(["a1", "ctrl", "a2"]);
    vi.advanceTimersByTime(FRAME_MS);
    expect(sends).toHaveLength(3);
    expect(misses).toEqual([]);
  });

  it.each<[string, { uninterruptible?: boolean } | null, string[]]>([
    ["drops audio but retains an uninterruptible control frame", { uninterruptible: true }, ["a1", "ctrl"]],
    ["never replays dropped audio frames", null, ["a1"]],
    ["drops unmarked control frames (back-compat with clear)", {}, ["a1"]],
  ])("clearInterruptible %s", (_case, control, expected) => {
    const { queue, sends, frame } = createPlayout();
    queue.enqueue([frame("a1"), frame("a2"), frame("a3")]);
    if (control) queue.enqueueControl(() => void sends.push("ctrl"), control);
    expect(sends).toEqual(["a1"]);

    expect(queue.clearInterruptible()).toBe(2 * FRAME_MS);
    expect(sends).toEqual(expected);
    vi.advanceTimersByTime(FRAME_MS * 5);
    expect(sends).toEqual(expected);
  });
});
