import { describe, expect, it } from "vitest";
import { buildSessionRecord, type TurnTimings } from "./session-record.js";
import { buildTimelines, endpointingMarker, FAST_TURN_FLOOR_MS } from "./turn-timeline.js";

function timelineOf(timings?: TurnTimings) {
  const message = { type: timings ? "metrics" : "speech_started", turnId: "t1", ...timings };
  return buildTimelines(buildSessionRecord([{ message, atMs: 0 }]).turns)[0]!;
}

function durations(timings: TurnTimings) {
  return timelineOf(timings).segments.map((s) => [s.label, s.durationMs]);
}

describe("turn timeline — segments", () => {
  it("derives consecutive segments from the marks", () => {
    const marks = {
      speechEndMs: 1000,
      textReadyMs: 1300,
      firstAudioByteMs: 2500,
      firstAudioPlayedMs: 2700,
      lastAudioPlayedMs: 6300,
      ttfaMs: 5300,
    };
    expect(durations(marks)).toEqual([
      ["Deciding you're done, transcribing, and thinking", 300],
      ["Voice (to first audio)", 1200],
      ["First audio out", 200],
      ["Agent speaking", 3600],
    ]);
    expect(timelineOf(marks).totalMs).toBe(5300);
  });

  it("starts each segment where the previous ended", () => {
    const { segments } = timelineOf({ speechEndMs: 100, textReadyMs: 200, firstAudioByteMs: 500 });
    expect(segments.map((s) => s.startMs)).toEqual([0, 100]);
  });

  it("marks the longest segment as slowest — where the time actually went", () => {
    const { segments } = timelineOf({ speechEndMs: 0, textReadyMs: 100, firstAudioByteMs: 2000, firstAudioPlayedMs: 2100 });
    expect(segments.filter((s) => s.slowest).map((s) => s.label)).toEqual(["Voice (to first audio)"]);
  });
});

describe("turn timeline — missing data is stated, not faked", () => {
  it("reports no-metrics rather than a zero-length lane", () => {
    expect(timelineOf()).toMatchObject({ unavailable: "no-metrics", segments: [] });
  });

  it("reports insufficient-marks when only one mark arrived", () => {
    expect(timelineOf({ speechEndMs: 100, ttfaMs: 900 })).toMatchObject({ unavailable: "insufficient-marks", totalMs: 900 });
  });

  it("collapses a missing middle mark without corrupting neighbours", () => {
    expect(durations({ speechEndMs: 0, firstAudioByteMs: 1000, lastAudioPlayedMs: 3000 })).toEqual([
      ["Voice (to first audio)", 1000],
      ["Agent speaking", 2000],
    ]);
  });

  it("never produces a negative duration from out-of-order marks", () => {
    expect(timelineOf({ speechEndMs: 1000, textReadyMs: 400 }).segments[0]?.durationMs).toBe(0);
  });
});

describe("turn timeline — the fast-turn floor", () => {
  it.each<[string, TurnTimings, object | undefined]>([
    ["flags an implausibly fast reply instead of celebrating it",
      { speechEndMs: 0, textReadyMs: 60, firstAudioByteMs: 400, ttfaMs: 480 }, { totalMs: 480, floorMs: FAST_TURN_FLOOR_MS }],
    ["does not flag a normal turn", { speechEndMs: 0, textReadyMs: 300, firstAudioByteMs: 1500, ttfaMs: 2000 }, undefined],
    ["does not flag a turn with no measurable total", { speechEndMs: 0, textReadyMs: 0, ttfaMs: 0 }, undefined],
  ])("%s", (_case, timings, flag) => {
    expect(timelineOf(timings).suspiciouslyFast).toEqual(flag);
  });
});

it("builds one timeline lane per turn off a SessionRecord", () => {
  const { turns } = buildSessionRecord([
    { message: { type: "agent_chunk", turnId: "t1", text: "a" }, atMs: 0 },
    {
      message: { type: "metrics", turnId: "t1", speechEndMs: 0, textReadyMs: 200, firstAudioByteMs: 900, ttfaMs: 1100 },
      atMs: 1,
    },
    { message: { type: "agent_chunk", turnId: "t2", text: "b" }, atMs: 2 },
  ]);
  const timelines = buildTimelines(turns);
  expect(timelines).toHaveLength(2);
  expect(timelines[0]?.segments).toHaveLength(2);
  expect(timelines[1]?.unavailable).toBe("no-metrics");
});

describe("turn timeline — endpointing marker", () => {
  it.each([
    ["provider_stt", /speech-to-text provider/i],
    ["smart_turn", /smart turn/i],
    ["timer", /timer/i],
  ])("names the %s owner in plain language, never the raw enum value", (owner, name) => {
    const { text } = endpointingMarker(owner, "end_of_speech");
    expect(text).toMatch(name);
    expect(text).not.toMatch(/provider_stt|smart_turn|eos\.turn/);
  });

  it.each([
    ["says force-finalized was a timeout, not a natural endpoint", "provider_stt", "force_finalized", "endpoint",
      /force-finalized.*timeout/i],
    ["says the cause is unknown rather than guessing when the owner is absent", undefined, undefined, "unknown", /unknown/i],
    ["flags a typed turn", "text", "typed", "typed", /typed/i],
  ])("%s", (_case, owner, reason, kind, text) => {
    expect(endpointingMarker(owner, reason)).toEqual({ kind, text: expect.stringMatching(text) });
  });

  it("never claims an endpointer fired for a typed turn", () => {
    expect(endpointingMarker("text", "typed").text).not.toMatch(/decided you had finished|force-finalized|marked the end/i);
  });
});
