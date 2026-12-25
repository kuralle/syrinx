import { render, screen, within } from "@testing-library/react";
import { buildSessionRecord } from "@kuralle-syrinx/browser-client/record";
import { describe, expect, it } from "vitest";

import { expectText, recordFrom } from "@/test/test-helpers";

import { TranscriptPanel } from "./TranscriptPanel";

const show = (...messages: readonly unknown[]) => render(<TranscriptPanel record={recordFrom(messages)} />);

const said = (turnId: string, transcript: string) => ({ type: "stt_output", turnId, transcript });
const reply = (turnId: string, text: string) => ({ type: "agent_chunk", turnId, text });
const BARGE_IN = { type: "agent_interrupted", turnId: "t1", reason: "barge_in" };

const showAt = (...events: readonly (readonly [number, { readonly type: string }])[]) =>
  render(<TranscriptPanel record={buildSessionRecord(events.map(([atMs, message]) => ({ atMs, message })))} />);

describe("TranscriptPanel", () => {
  it("teaches what will appear before any turn exists", () => {
    show();
    expectText("transcript-panel", /connect and speak/i);
  });

  it("groups user and assistant turns by turnId", () => {
    show(said("t1", "Add Biology 101."), reply("t1", "Done."), said("t2", "Thanks."), reply("t2", "Anytime."));
    for (const testId of ["transcript-turn", "transcript-user", "transcript-assistant"]) {
      expect(screen.getAllByTestId(testId)).toHaveLength(2);
    }
  });

  describe("interim → final", () => {
    const interim = { type: "stt_chunk", turnId: "t1", transcript: "hel" };

    it("renders interim user text visibly provisional (muted, italic)", () => {
      show(interim);
      expectText("transcript-user-interim", "hel", /listening/i);
      const bubble = screen.getByTestId("transcript-user-interim");
      expect(bubble).toHaveClass("italic");
      expect(bubble).not.toHaveTextContent(/confident/i);
      expect(screen.queryByTestId("transcript-user")).not.toBeInTheDocument();
    });

    it("replaces the interim in place with the final and shows confidence", () => {
      show(interim, { ...said("t1", "Add Biology 101."), confidence: 0.92 });
      expect(screen.queryByTestId("transcript-user-interim")).not.toBeInTheDocument();
      expectText("transcript-user", "Add Biology 101.", "92% confident");
      expect(screen.getByTestId("transcript-user")).not.toHaveClass("italic");
      expect(screen.getByTestId("transcript-user")).not.toHaveTextContent(/^hel$/);
    });
  });

  describe("barge-in", () => {
    it("renders the interruption inline with its reason and the elapsed time into the turn", () => {
      showAt([0, reply("t1", "Let me look ")], [500, reply("t1", "that up.")], [1200, BARGE_IN]);
      expectText("transcript-interruption", /you started speaking/i, "1.20s");
      expect(screen.getByTestId("transcript-interruption")).not.toHaveTextContent("barge_in");
      expect(screen.getByTestId("transcript-interruption")).toHaveAttribute("data-turn", "t1");
    });

    it("computes elapsed time from the turn's actual start, not from zero", () => {
      showAt([0, reply("earlier", "prior turn")], [3000, reply("t1", "speaking")], [3700, BARGE_IN]);
      const marker = screen.getByTestId("transcript-interruption");
      expect(within(marker).getByText(/700ms/)).toBeInTheDocument();
      expect(marker).not.toHaveTextContent("3.70s");
    });
  });

  describe("tool cues", () => {
    it.each([
      ["arms an indicator", "started", {}, [/working/i], /slow|done|failed/i],
      ["escalates and shows the running time", "delayed", { afterMs: 1500 }, [/slow/i, "1.50s"], /failed/i],
      ["clears the indicator", "complete", {}, [/done/i], /slow|failed/i],
    ])("%s on `%s`", (_case, phase, extra, texts, absent) => {
      show({ type: `tool_call_${phase}`, turnId: "t1", toolId: "x", toolName: "search_catalog", ...extra });
      expect(screen.getByTestId("transcript-tool")).toHaveAttribute("data-phase", phase);
      expectText("transcript-tool", ...texts);
      expect(screen.getByTestId("transcript-tool")).not.toHaveTextContent(absent);
    });

    it("renders `failed` visually distinct from `delayed` (not just a slow tool)", () => {
      const call = { turnId: "t1", toolId: "x", toolName: "search_catalog" };
      const { rerender } = show({ type: "tool_call_delayed", ...call, afterMs: 1500 });
      const badge = () => screen.getByTestId("transcript-tool").querySelector("span");
      expect(badge()).toHaveClass("bg-amber-50");

      rerender(<TranscriptPanel record={recordFrom([{ type: "tool_call_failed", ...call }])} />);
      expect(screen.getByTestId("transcript-tool")).toHaveAttribute("data-phase", "failed");
      expectText("transcript-tool", /failed/i);
      expect(badge()).toHaveClass("bg-red-50");
      expect(badge()).not.toHaveClass("bg-amber-50");
    });

    it("makes the tool name, arguments, and result inspectable inline", () => {
      show(
        { type: "agent_tool_call", turnId: "t1", id: "x", name: "search_catalog", args: { query: "biology" } },
        { type: "tool_call_complete", turnId: "t1", toolId: "x", toolName: "search_catalog" },
        { type: "agent_tool_result", turnId: "t1", id: "x", result: { hits: 3 } },
      );
      expect(screen.getByTestId("transcript-tool")).toHaveAttribute("data-tool-name", "search_catalog");
      expectText("transcript-tool", "search_catalog");
      expectText("transcript-tool-args", "query", "biology");
      expectText("transcript-tool-result", "hits", "3");
    });
  });
});
