import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectText, recordFrom } from "@/test/test-helpers";

import { Timeline } from "./Timeline";

const SPOKEN = { type: "metrics", turnId: "t1", speechEndMs: 0, textReadyMs: 300, firstAudioByteMs: 1500, ttfaMs: 2000 };

const show = (messages: readonly unknown[], textTurnIds?: ReadonlySet<string>) =>
  render(<Timeline record={recordFrom(messages)} textTurnIds={textTurnIds} />);

describe("Timeline", () => {
  it("teaches what will appear before any turn exists", () => {
    show([]);
    expectText("timeline-empty", /speak, or send a text turn/i);
  });

  it("labels segments in plain language", () => {
    show([SPOKEN]);
    expect(screen.getByTitle(/deciding you're done/i)).toBeInTheDocument();
    expect(screen.getByTitle(/thinking/i)).toBeInTheDocument();
  });

  it("warns on an implausibly fast turn instead of showing it as good", () => {
    show([{ ...SPOKEN, textReadyMs: 60, firstAudioByteMs: 400, ttfaMs: 480 }]);
    expectText("fast-turn-warning", /below the .* floor/i, /still speaking/i);
  });

  it("says so when the backend sends no timings, rather than drawing an empty lane", () => {
    show([{ type: "agent_chunk", turnId: "t1", text: "hi" }]);
    expect(screen.getByText(/does not send per-turn timings/i)).toBeInTheDocument();
    expect(screen.queryByTestId("fast-turn-warning")).not.toBeInTheDocument();
  });

  it("charts a typed turn's real voice timings and names what it skipped", () => {
    const typed = {
      type: "metrics",
      turnId: "t1",
      textReadyMs: 1_000_000,
      firstAudioByteMs: 1_000_454,
      firstAudioPlayedMs: 1_000_459,
      lastAudioPlayedMs: 1_008_439,
    };
    show([typed], new Set(["t1"]));

    expectText("timeline-text-turn", /nothing transcribed you/i, /still spoken/i);
    expect(screen.getByTitle(/voice \(to first audio\)/i)).toBeInTheDocument();
    expectText("timeline-lane", "454ms");
    expect(screen.queryByTestId("fast-turn-warning")).not.toBeInTheDocument();
  });

  it("keeps a spoken turn's audio stages when only some turns were typed", () => {
    show([SPOKEN, { type: "metrics", turnId: "t2", llmTtftMs: 500, ttfaMs: 900 }], new Set(["t2"]));
    expect(screen.getAllByTestId("timeline-lane")).toHaveLength(2);
    expect(screen.getByTitle(/deciding you're done/i)).toBeInTheDocument();
    expect(screen.getAllByTestId("timeline-text-turn")).toHaveLength(1);
  });

  it("shows a turn with timings alongside one without", () => {
    show([SPOKEN, { type: "agent_chunk", turnId: "t2", text: "no metrics here" }]);
    expect(screen.getAllByTestId("timeline-lane")).toHaveLength(2);
    expect(screen.getByText(/does not send per-turn timings/i)).toBeInTheDocument();
  });

  it.each([
    [
      "the speech-to-text provider",
      "provider_stt",
      "end_of_speech",
      "endpoint",
      [/speech-to-text provider/i, /finished speaking/i],
    ],
    ["Smart Turn", "smart_turn", "end_of_speech", "endpoint", [/smart turn/i]],
    ["a timeout for a force-finalized turn", "provider_stt", "force_finalized", "endpoint", [/force-finalized/i, /timeout/i]],
    ["an unknown cause when the backend omits the owner", undefined, undefined, "unknown", [/unknown/i]],
  ])("names %s in plain language as what ended the turn", (_case, endpointingOwner, endpointingReason, kind, texts) => {
    show([{ ...SPOKEN, endpointingOwner, endpointingReason }]);
    expect(screen.getByTestId("timeline-endpointing")).toHaveAttribute("data-endpoint-kind", kind);
    expectText("timeline-endpointing", ...texts);
    expect(screen.getByTestId("timeline-endpointing")).not.toHaveTextContent("provider_stt");
  });

  it("detects a typed turn from the wire and never claims an endpointer fired", () => {
    show([
      {
        type: "metrics",
        turnId: "t1",
        textReadyMs: 100,
        firstAudioByteMs: 600,
        ttfaMs: 900,
        endpointingOwner: "text",
        endpointingReason: "typed",
      },
    ]);
    expect(screen.getByTestId("timeline-text-turn")).toBeInTheDocument();
    expect(screen.queryByTestId("timeline-endpointing")).not.toBeInTheDocument();
  });
});
