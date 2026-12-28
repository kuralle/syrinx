import { describe, expect, it } from "vitest";
import { PlayoutLedger } from "./playout-ledger.js";

const REPLY = "Alpha beta gamma delta epsilon.";
const WORDS = [
  { word: "Alpha", startMs: 0, endMs: 200 },
  { word: "beta", startMs: 220, endMs: 400 },
  { word: "gamma", startMs: 420, endMs: 600 },
];

function speaking(playedOutMs: number): PlayoutLedger {
  const ledger = new PlayoutLedger();
  ledger.noteEmittedText("c1", REPLY);
  ledger.noteAudio("c1", 1_000, 0);
  ledger.noteProgress("c1", false, playedOutMs);
  return ledger;
}

describe("PlayoutLedger", () => {
  it("commits the exact words when timestamps cover the playout position", () => {
    const ledger = speaking(410);
    ledger.noteWordTimestamps("c1", WORDS.slice(0, 1));
    ledger.noteWordTimestamps("c1", WORDS.slice(1));
    expect(ledger.commitBargeIn("c1")).toEqual({ heard: "Alpha beta", playedOutMs: 410, precision: "exact" });
  });

  it("stays exact past the last word once every emitted word is timed", () => {
    const ledger = new PlayoutLedger();
    ledger.noteEmittedText("c1", "Alpha beta gamma");
    ledger.noteProgress("c1", false, 900);
    ledger.noteWordTimestamps("c1", WORDS);
    expect(ledger.commitBargeIn("c1")).toMatchObject({ heard: "Alpha beta gamma", precision: "exact" });
  });

  it("reports a lower bound when playout ran past the timed words", () => {
    const ledger = speaking(900);
    ledger.noteWordTimestamps("c1", WORDS);
    expect(ledger.commitBargeIn("c1")).toMatchObject({ heard: "Alpha beta gamma", precision: "bounded" });
  });

  it("estimates at 15 characters per second, cut at a word boundary", () => {
    expect(speaking(1_000).commitBargeIn("c1")).toEqual({
      heard: "Alpha beta",
      playedOutMs: 1_000,
      precision: "estimated",
    });
    expect(speaking(60_000).commitBargeIn("c1").heard).toBe(REPLY);
  });

  it.each([
    ["slow", 4_000, "Alpha beta"],
    ["fast", 1_000, "Alpha beta gamma delta"],
  ])("measures a %s voice by the length of its finished reply", (_voice, replyMs, heard) => {
    const ledger = new PlayoutLedger();
    ledger.noteEmittedText("c1", REPLY);
    ledger.noteAudio("c1", replyMs / 2, 0);
    ledger.noteAudio("c1", replyMs / 2, 0);
    ledger.noteSynthesisEnd("c1");
    ledger.noteProgress("c1", false, replyMs === 4_000 ? 1_600 : 850);
    expect(ledger.commitBargeIn("c1")).toMatchObject({ heard, precision: "estimated" });
  });

  it("does not claim more of a slow reply than the audio made so far allows", () => {
    const ledger = new PlayoutLedger();
    ledger.noteEmittedText("c1", REPLY);
    ledger.noteAudio("c1", 6_000, 0);
    ledger.noteProgress("c1", false, 1_500);
    expect(ledger.commitBargeIn("c1").heard).toBe("Alpha");
  });

  it("knows that a number takes longer to say than to write", () => {
    const ledger = new PlayoutLedger();
    ledger.noteEmittedText("c1", "Your code is 4 7 1 9 0 3 and it works today.");
    ledger.noteAudio("c1", 5_000, 0);
    ledger.noteSynthesisEnd("c1");
    ledger.noteProgress("c1", false, 2_500);
    expect(ledger.commitBargeIn("c1").heard).toBe("Your code is 4 7 1");
  });

  it("is unavailable when nothing played or nothing was spoken", () => {
    const unavailable = { heard: "", precision: "unavailable" };
    expect(speaking(0).commitBargeIn("c1")).toMatchObject(unavailable);
    expect(new PlayoutLedger().commitBargeIn("never")).toEqual({ ...unavailable, playedOutMs: 0 });
    const silent = new PlayoutLedger();
    silent.noteProgress("c1", false, 500);
    expect(silent.commitBargeIn("c1")).toMatchObject(unavailable);
  });

  it("joins emitted segments and keeps contexts apart", () => {
    const ledger = new PlayoutLedger();
    ledger.noteEmittedText("c1", "First sentence.");
    ledger.noteEmittedText("c1", "Second one.");
    ledger.noteEmittedText("c2", "Other reply.");
    expect(ledger.emittedText("c1")).toBe("First sentence. Second one.");
    ledger.clear("c1");
    expect(ledger.emittedText("c1")).toBe("");
    expect(ledger.emittedText("c2")).toBe("Other reply.");
  });

  it("drives the playout clock and forgets everything on clearAll", () => {
    const ledger = speaking(400);
    expect(ledger.clock.isActive("c1")).toBe(true);
    ledger.clearAll();
    expect(ledger.clock.isActive("c1")).toBe(false);
    expect(ledger.commitBargeIn("c1")).toEqual({ heard: "", playedOutMs: 0, precision: "unavailable" });
  });

  it("evicts finished contexts, never one still playing", () => {
    const ledger = speaking(1_000);
    for (let i = 0; i < 200; i += 1) ledger.noteEmittedText(`later-${i}`, "Reply.");
    expect(ledger.emittedText("later-0")).toBe("");
    expect(ledger.emittedText("later-199")).toBe("Reply.");
    expect(ledger.commitBargeIn("c1").heard).toBe("Alpha beta");
  });
});
