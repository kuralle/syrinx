import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectText, recordFrom } from "@/test/test-helpers";

import { MetricsPanel } from "./MetricsPanel";

const metrics = (turnId: string, timings: Record<string, number>) => ({ type: "metrics", turnId, ...timings });
const reply = (turnId: string) => ({ type: "agent_chunk", turnId, text: "a" });

const show = (messages: readonly unknown[], textTurnIds?: ReadonlySet<string>) =>
  render(<MetricsPanel record={recordFrom(messages)} textTurnIds={textTurnIds} />);

describe("MetricsPanel", () => {
  it("says there are no turns yet rather than showing zeroes", () => {
    show([]);
    expectText("metrics-unavailable", /no turns yet/i);
  });

  it("explains when turns happened but the backend sent no timings", () => {
    show([reply("t1"), reply("t2")]);
    expectText("metrics-unavailable", /2 turns recorded/i, /no per-turn timings/i);
  });

  it("renders a row per stage that has data", () => {
    show([
      metrics("t1", { eouDelayMs: 100, llmTtftMs: 900, ttfaMs: 1500 }),
      metrics("t2", { eouDelayMs: 200, llmTtftMs: 1100, ttfaMs: 1900 }),
    ]);
    expect(screen.getByTestId("metrics-row-stt")).toBeInTheDocument();
    expect(screen.getByTestId("metrics-row-llm")).toBeInTheDocument();
    expect(screen.queryByTestId("metrics-row-tts")).not.toBeInTheDocument();
  });

  it("discloses when aggregates cover only some turns", () => {
    show([metrics("t1", { ttfaMs: 1500 }), reply("t2")]);
    expectText("metrics-partial", /1 of 2 turns/i);
  });

  it("warns about implausibly fast turns instead of presenting them as good", () => {
    show([metrics("t1", { ttfaMs: 1500 }), metrics("premature", { ttfaMs: 420 })]);
    expectText("metrics-fast-warning", /premature/, /still speaking/i, /not a fast agent/i);
  });

  it("counts a typed turn in the voice rows, because a typed turn is still spoken", () => {
    const spoken = metrics("t1", { eouDelayMs: 200, llmTtftMs: 1000, ttsTtfbMs: 300, ttfaMs: 1800 });
    show([spoken, metrics("typed", { ttsTtfbMs: 454 })], new Set(["typed"]));
    expectText("metrics-row-stt", "1");
    expectText("metrics-row-tts", "2");
    expectText("metrics-text-turns", /1 of these turn was typed/i, /still spoken/i);
  });

  it("omits the transcription row when no turn was ever transcribed", () => {
    show([metrics("typed", { ttsTtfbMs: 454 })], new Set(["typed"]));
    expect(screen.queryByTestId("metrics-row-stt")).not.toBeInTheDocument();
    expectText("metrics-row-tts", "454ms");
  });

  it("does not warn when every turn is above the floor", () => {
    show([metrics("t1", { ttfaMs: 1500 })]);
    expect(screen.queryByTestId("metrics-fast-warning")).not.toBeInTheDocument();
  });
});
