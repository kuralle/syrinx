import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectText, recordFrom } from "@/test/test-helpers";

import { AgentErrorPanel } from "./AgentErrorPanel";
import { TranscriptPanel } from "./TranscriptPanel";

const error = (component: string, category: string, message: string, turnId?: string) => ({
  type: "error",
  component,
  category,
  message,
  ...(turnId && { turnId }),
});

const show = (...messages: readonly unknown[]) => render(<AgentErrorPanel record={recordFrom(messages)} />);
const textsOf = (testId: string) => screen.getAllByTestId(testId).map((element) => element.textContent);

describe("AgentErrorPanel", () => {
  it("shows nothing on a clean session", () => {
    const { container } = show({ type: "turn_complete", turnId: "t1", transcript: "hi" });
    expect(container).toBeEmptyDOMElement();
  });

  it("names which part failed, in words, and keeps the raw component beside it", () => {
    show(error("stt.error", "authentication", "401 from Deepgram", "t1"));
    expectText("agent-error-subject", "Transcription failed");
    expectText("agent-error-message", "401 from Deepgram");
    expectText("agent-error-raw", "stt.error · authentication");
    expectText("agent-error-cause", /check the API key/i);
  });

  it("correlates each error with its turn, and says so when there is no turn", () => {
    show(error("session", "initialization", "no key"), error("llm.error", "rate_limit", "429", "t7"));
    const wheres = textsOf("agent-error-where");
    expect(wheres.some((text) => text?.includes("turn t7"))).toBe(true);
    expect(wheres.some((text) => text?.includes("outside any turn"))).toBe(true);
  });

  it("renders a recoverable error visually distinct from a fatal one", () => {
    show(error("llm.error", "rate_limit", "429", "t1"), error("tts.error", "authentication", "401", "t2"));
    const rows = screen.getAllByTestId("agent-error");
    expect(new Set(rows.map((row) => row.getAttribute("data-severity")))).toEqual(new Set(["recoverable", "fatal"]));
    expect(textsOf("agent-error-severity")).toContain("Session survived");
    expect(textsOf("agent-error-severity")).toContain("Ended the session");
    expect(new Set(rows.map((row) => row.className)).size).toBe(2);
  });

  it("says the effect is not known rather than guessing at an unmapped category", () => {
    show(error("llm.error", "brand_new", "?", "t1"));
    expect(screen.getByTestId("agent-error")).toHaveAttribute("data-severity", "unknown");
    expectText("agent-error-severity", "Effect not known");
    expectText("agent-error-unknown", /not one the studio can map/i);
  });

  it("keeps every error, rather than the latest replacing the one before", () => {
    show(
      error("llm.error", "rate_limit", "first", "t1"),
      error("llm.error", "network_timeout", "second", "t2"),
      error("llm.error", "rate_limit", "third", "t3"),
    );
    expect(screen.getAllByTestId("agent-error")).toHaveLength(3);
    expectText("agent-errors-summary", /3 reported this session/i, /3 the session survived/i);
    expect(screen.getAllByTestId("agent-error-message")[0]).toHaveTextContent("third");
  });

  it("renders an injected reasoner error without terminating the session view", () => {
    const record = recordFrom([
      { type: "stt_output", turnId: "t1", transcript: "book me a table" },
      error("llm.error", "rate_limit", "429 slow down", "t1"),
      { type: "agent_chunk", turnId: "t1", text: "Sorry, let me try again." },
      { type: "turn_complete", turnId: "t1", transcript: "book me a table" },
    ]);
    render(
      <>
        <AgentErrorPanel record={record} />
        <TranscriptPanel record={record} />
      </>,
    );
    expect(screen.getByTestId("agent-error")).toHaveAttribute("data-severity", "recoverable");
    expectText("agent-error-severity", "Session survived");
    expect(screen.getByText("book me a table")).toBeInTheDocument();
    expect(screen.getByText(/let me try again/i)).toBeInTheDocument();
  });

  it("uses plain language in the headline, never the message name", () => {
    show(error("llm.error", "rate_limit", "429", "t1"));
    expectText("agent-error-subject", "The reasoner failed");
    expect(screen.getByTestId("agent-error-subject")).not.toHaveTextContent("llm.error");
  });
});
