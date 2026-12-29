import { describe, expect, it } from "vitest";
import { IdleTimeoutManager } from "./idle-timeout.js";
import { SessionState } from "./packets.js";
import { PipelineBusImpl } from "./pipeline-bus.js";
import { DeadlineTimer, type ScheduledCallback, type Scheduler } from "./scheduler.js";
import { TtsPlayoutClock } from "./tts-playout-clock.js";
import { VoiceSessionWatchdogs } from "./voice-agent-session-util.js";
import type { VoicePlugin } from "./plugin-contract.js";

class VirtualClock implements Scheduler {
  nowMs = 0;
  scheduleCalls = 0;
  private readonly timers = new Map<string, { at: number; cb: ScheduledCallback }>();

  readonly now = (): number => this.nowMs;

  schedule(key: string, delayMs: number, cb: ScheduledCallback): void {
    this.scheduleCalls += 1;
    this.timers.set(key, { at: this.nowMs + delayMs, cb });
  }

  cancel(key: string): void {
    this.timers.delete(key);
  }

  advance(ms: number): void {
    const until = this.nowMs + ms;
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.nowMs = due[1].at;
      void due[1].cb();
    }
    this.nowMs = until;
  }
}

function watchdogsWith(clock: VirtualClock, finalized: Array<{ contextId: string; atMs: number }>): VoiceSessionWatchdogs {
  const plugin: VoicePlugin & { forceFinalize(contextId?: string): void } = {
    initialize: async () => {},
    close: async () => {},
    forceFinalize: (contextId) => finalized.push({ contextId: contextId ?? "", atMs: clock.nowMs }),
  };
  return new VoiceSessionWatchdogs({
    bus: new PipelineBusImpl(),
    plugins: new Map([["stt", plugin]]),
    ttsPlayout: new TtsPlayoutClock(),
    sttForceFinalizeTimeoutMs: 100,
    vaqiMissedResponseMs: 0,
    ttsStallMs: 0,
    inputCadenceTimeoutMs: 0,
    getSessionState: () => SessionState.Ready,
    isGenerationInterrupted: () => false,
    isGenerating: () => false,
    onVaqiMissedResponseFired: () => {},
    onWordsLeftUnfinished: () => {},
    scheduler: clock,
    now: clock.now,
  });
}

describe("deadline watchdogs", () => {
  it("schedules one timer across 500 rapid frames and still fires at last frame + timeout", () => {
    const clock = new VirtualClock();
    const finalized: Array<{ contextId: string; atMs: number }> = [];
    const watchdogs = watchdogsWith(clock, finalized);

    for (let frame = 0; frame < 500; frame += 1) {
      watchdogs.scheduleSttForceFinalize("turn-1");
      clock.advance(0.1);
    }
    expect(clock.scheduleCalls).toBe(1);
    expect(finalized).toEqual([]);

    const lastFrameMs = clock.nowMs - 0.1;
    clock.advance(200);

    expect(finalized).toHaveLength(1);
    expect(finalized[0]!.contextId).toBe("turn-1");
    expect(finalized[0]!.atMs).toBeCloseTo(lastFrameMs + 100, 5);
  });

  it("finalizes the context of the most recent frame", () => {
    const clock = new VirtualClock();
    const finalized: Array<{ contextId: string; atMs: number }> = [];
    const watchdogs = watchdogsWith(clock, finalized);

    watchdogs.scheduleSttForceFinalize("turn-1");
    clock.advance(60);
    watchdogs.scheduleSttForceFinalize("turn-2");
    clock.advance(99);
    expect(finalized).toEqual([]);
    clock.advance(1);

    expect(finalized).toEqual([{ contextId: "turn-2", atMs: 160 }]);
  });

  it("fires on the earlier deadline when a re-arm shortens it, and never after clear", () => {
    const clock = new VirtualClock();
    const fired: number[] = [];
    const timer = new DeadlineTimer(clock, "k", clock.now, () => fired.push(clock.nowMs));

    timer.arm(500);
    timer.arm(50);
    clock.advance(50);
    expect(fired).toEqual([50]);

    timer.arm(100);
    timer.clear();
    clock.advance(1_000);
    expect(fired).toEqual([50]);
  });

  it("expires when the scheduler delivers the wake, even if the clock reads early or the wake is synchronous", () => {
    const fired: string[] = [];
    const wakes: ScheduledCallback[] = [];
    const manual: Scheduler = { schedule: (_key, _delayMs, cb) => wakes.push(cb), cancel: () => {} };
    new DeadlineTimer(manual, "k", () => 0, () => fired.push("manual")).arm(100);
    for (const wake of wakes.splice(0)) void wake();

    const eager: Scheduler = { schedule: (_key, _delayMs, cb) => void cb(), cancel: () => {} };
    new DeadlineTimer(eager, "k", () => 0, () => fired.push("eager")).arm(100);

    expect(fired).toEqual(["manual", "eager"]);
  });

  it("never arms the idle timer again once disposed", () => {
    const clock = new VirtualClock();
    const idle = new IdleTimeoutManager(new PipelineBusImpl(), { durationMs: 1_000 }, clock, clock.now);
    idle.start();
    idle.dispose();
    const scheduledBeforeDispose = clock.scheduleCalls;

    idle.handleStart({ kind: "behavior.idle_timeout_start", contextId: "late", timestampMs: 0 });
    idle.start();
    idle.extend(500);

    expect(clock.scheduleCalls).toBe(scheduledBeforeDispose);
  });

  it("does not re-schedule the idle timer for each extension, and times out after the final one", () => {
    const clock = new VirtualClock();
    const bus = new PipelineBusImpl();
    const injected: number[] = [];
    bus.on("inject.message", () => {
      injected.push(clock.nowMs);
    });
    void bus.start();
    const idle = new IdleTimeoutManager(bus, { durationMs: 1_000, maxConsecutive: 0 }, clock, clock.now);

    idle.start();
    for (let chunk = 1; chunk <= 200; chunk += 1) {
      idle.extend(chunk * 20);
      clock.advance(1);
    }
    expect(clock.scheduleCalls).toBe(1);

    const expiresAtMs = 199 + 1_000 + 200 * 20;
    clock.advance(expiresAtMs - clock.nowMs - 1);
    expect(clock.scheduleCalls).toBeLessThanOrEqual(3);
    clock.advance(1);

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(injected).toHaveLength(1);
        bus.stop();
        idle.dispose();
        resolve();
      }, 0);
    });
  });
});
