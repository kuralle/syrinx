import { describe, expect, it } from "vitest";
import { TurnSegmentation } from "./iu-segmentation.js";

const CTX = "ctx-1";

function startTurn() {
  const seg = new TurnSegmentation(() => {});
  seg.beginTurn(CTX);
  const hear = (text: string, { final }: { final: boolean }) => {
    seg.onSttPartial(CTX);
    if (final) seg.onSttResult(CTX);
    seg.recordUserTranscript(CTX, text);
  };
  const userTexts = () =>
    seg
      .committedTranscript(CTX)
      .filter((message) => message.role === "user")
      .map((message) => message.text);
  return { seg, hear, userTexts };
}

describe("user transcript accumulation across STT finals", () => {
  it("keeps every final in a turn, not only the last", () => {
    const { hear, userTexts } = startTurn();
    hear("Does Biology 101 have a separate lab fee", { final: true });
    hear("because that changes how I plan my payment.", { final: true });

    expect(userTexts().join(" ")).toContain("lab fee");
    expect(userTexts().join(" ")).toContain("payment");
  });

  it("still replaces interim text rather than accumulating it", () => {
    const { seg, hear, userTexts } = startTurn();
    hear("Does Biology", { final: false });
    hear("Does Biology 101 have a lab fee", { final: false });
    seg.onSttResult(CTX);

    expect(userTexts()).toEqual(["Does Biology 101 have a lab fee"]);
  });

  it("does not duplicate an interim when its final refines it, in session call order", () => {
    const { hear, userTexts } = startTurn();
    hear("Does Biology 101 have a lab", { final: false });
    hear("Does Biology 101 have a separate lab fee", { final: true });

    expect(userTexts()).toEqual(["Does Biology 101 have a separate lab fee"]);
  });

  it("does not bleed accumulated text into the next turn", () => {
    const { seg, hear, userTexts } = startTurn();
    hear("first turn unique phrase", { final: false });
    seg.onSttResult(CTX);

    seg.beginTurn(CTX);
    hear("second turn only", { final: false });
    seg.onSttResult(CTX);

    expect(userTexts().at(-1)).toBe("second turn only");
  });
});
