import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TtsPlayoutClock } from "./tts-playout-clock.js";

describe("TtsPlayoutClock", () => {
  let clock: TtsPlayoutClock;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    clock = new TtsPlayoutClock();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks a context active on the first audio chunk", () => {
    expect(clock.isActive("c1")).toBe(false);
    clock.noteAudio("c1", 100, 0);
    expect(clock.isActive("c1")).toBe(true);
    expect(clock.latestActive()).toBe("c1");
  });

  it.each([
    ["one chunk", [200]],
    ["two chunks, advancing the cursor instead of resetting it", [100, 100]],
  ])("keeps a context interruptible until its playout estimate elapses, then releases: %s", (_name, chunks) => {
    for (const durationMs of chunks) clock.noteAudio("c1", durationMs, 0);
    clock.scheduleRelease("c1", 0);
    vi.advanceTimersByTime(199);
    expect(clock.isActive("c1")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("releases immediately when the playout estimate has already passed", () => {
    clock.noteAudio("c1", 50, 0);
    vi.setSystemTime(100);
    clock.scheduleRelease("c1", 100);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("lets real transport playout override the estimate: the timer must not pre-empt", () => {
    clock.noteAudio("c1", 100, 0);
    clock.scheduleRelease("c1", 0);
    clock.noteProgress("c1", false);
    vi.advanceTimersByTime(500);
    expect(clock.isActive("c1")).toBe(true);
    clock.noteProgress("c1", true);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("releases on completed progress even when no release was scheduled", () => {
    clock.noteAudio("c1", 100, 0);
    clock.noteProgress("c1", false);
    expect(clock.isActive("c1")).toBe(true);
    clock.noteProgress("c1", true);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("reports the most-recently-added active context as latest", () => {
    clock.noteAudio("a", 10, 0);
    clock.noteAudio("b", 10, 0);
    expect(clock.latestActive()).toBe("b");
    clock.release("b");
    expect(clock.latestActive()).toBe("a");
    clock.release("a");
    expect(clock.latestActive()).toBe("");
  });

  it("clear() drops all state and cancels pending release timers", () => {
    clock.noteAudio("c1", 100, 0);
    clock.scheduleRelease("c1", 0);
    clock.clear();
    expect(clock.isActive("c1")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(clock.latestActive()).toBe("");
  });
});
