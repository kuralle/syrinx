import { describe, expect, it } from "vitest";
import { TURN_COMPLETION_PROMPT_MIXIN, TurnCompletionStreamFilter } from "./turn-completion-tagger.js";

function run(chunks: readonly string[]) {
  const filter = new TurnCompletionStreamFilter();
  const emitted = chunks.map((chunk) => filter.push(chunk).emit);
  const end = filter.finish();
  return { tag: end.tag, text: emitted.join("") + end.emit };
}

function splits(text: string): string[][] {
  const chars = [...text];
  const out: string[][] = [[text], chars];
  for (let cut = 1; cut < chars.length; cut += 1) out.push([chars.slice(0, cut).join(""), chars.slice(cut).join("")]);
  return out;
}

describe("TurnCompletionStreamFilter", () => {
  it.each([
    ["✓ Hello there.", "complete", "Hello there."],
    ["✓Hello.", "complete", "Hello."],
    ["✓  Two spaces.", "complete", " Two spaces."],
    [" \n✓ ආයුබෝවන් 👋", "complete", "ආයුබෝවන් 👋"],
    ["✓", "complete", ""],
    ["○", "incomplete_short", ""],
    ["  ○ ignored words", "incomplete_short", ""],
    ["◐", "incomplete_long", ""],
    ["◐ take your time ✓", "incomplete_long", ""],
    ["No marker here.", "complete", "No marker here."],
    ["  Leading spaces, no marker.", "complete", "  Leading spaces, no marker."],
    ["Mid ✓ marker ○ stays.", "complete", "Mid ✓ marker ○ stays."],
    ["   ", "complete", "   "],
    ["", "complete", ""],
  ] as const)("reads %j as %s at every chunk boundary", (input, tag, text) => {
    for (const chunks of splits(input)) expect(run(chunks), JSON.stringify(chunks)).toEqual({ tag, text });
  });

  it("stays undecided through leading whitespace and decides on the first visible character", () => {
    const filter = new TurnCompletionStreamFilter();
    expect(filter.push(" ")).toEqual({ emit: "", decided: false });
    expect(filter.push("✓")).toEqual({ tag: "complete", emit: "", decided: true });
    expect(filter.push(" Yes")).toEqual({ tag: "complete", emit: "Yes", decided: true });
    expect(filter.push(" sir")).toEqual({ tag: "complete", emit: " sir", decided: true });
    expect(filter.finish()).toEqual({ tag: "complete", emit: "" });
  });

  it("teaches the model every marker the filter reads", () => {
    for (const marker of ["✓", "○", "◐"]) expect(TURN_COMPLETION_PROMPT_MIXIN).toContain(marker);
  });
});
