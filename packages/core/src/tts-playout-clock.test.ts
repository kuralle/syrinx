import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TtsPlayoutClock } from "./tts-playout-clock.js";

describe("TtsPlayoutClock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks a context active on the first audio chunk", () => {
    const clock = new TtsPlayoutClock();
    expect(clock.isActive("c1")).toBe(false);
    clock.noteAudio("c1", 100, Date.now());
    expect(clock.isActive("c1")).toBe(true);
    expect(clock.latestActive()).toBe("c1");
  });

  it("keeps a context interruptible until its playout estimate elapses, then releases", () => {
    const clock = new TtsPlayoutClock();
    clock.noteAudio("c1", 200, Date.now());
    clock.scheduleRelease("c1", Date.now());
    expect(clock.isActive("c1")).toBe(true);
    vi.advanceTimersByTime(199);
    expect(clock.isActive("c1")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("releases immediately when the playout estimate has already passed", () => {
    const clock = new TtsPlayoutClock();
    clock.noteAudio("c1", 50, Date.now());
    vi.setSystemTime(100);
    clock.scheduleRelease("c1", Date.now());
    expect(clock.isActive("c1")).toBe(false);
  });

  it("lets real transport playout override the estimate: the timer must not pre-empt", () => {
    const clock = new TtsPlayoutClock();
    clock.noteAudio("c1", 100, Date.now());
    clock.scheduleRelease("c1", Date.now());
    clock.noteProgress("c1", false);
    vi.advanceTimersByTime(500);
    expect(clock.isActive("c1")).toBe(true);
    clock.noteProgress("c1", true);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("advances the playout cursor across chunks instead of resetting it", () => {
    const clock = new TtsPlayoutClock();
    clock.noteAudio("c1", 100, Date.now());
    clock.noteAudio("c1", 100, Date.now());
    clock.scheduleRelease("c1", Date.now());
    vi.advanceTimersByTime(150);
    expect(clock.isActive("c1")).toBe(true);
    vi.advanceTimersByTime(50);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("reports the most-recently-added active context as latest", () => {
    const clock = new TtsPlayoutClock();
    clock.noteAudio("a", 10, Date.now());
    clock.noteAudio("b", 10, Date.now());
    expect(clock.latestActive()).toBe("b");
    clock.release("b");
    expect(clock.latestActive()).toBe("a");
    clock.release("a");
    expect(clock.latestActive()).toBe("");
  });

  it("noteProgress releases the context only on complete", () => {
    const clock = new TtsPlayoutClock();
    clock.noteAudio("c1", 100, Date.now());
    clock.noteProgress("c1", false);
    expect(clock.isActive("c1")).toBe(true);
    clock.noteProgress("c1", true);
    expect(clock.isActive("c1")).toBe(false);
  });

  it("clear() drops all state and cancels pending release timers", () => {
    const clock = new TtsPlayoutClock();
    clock.noteAudio("c1", 100, Date.now());
    clock.scheduleRelease("c1", Date.now());
    clock.clear();
    expect(clock.isActive("c1")).toBe(false);
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(clock.latestActive()).toBe("");
  });
});
