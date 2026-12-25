import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { expectText, recordFrom } from "@/test/test-helpers";

import { EventLog } from "./EventLog";

const READY = { type: "ready", sessionId: "s1", audio: { inputSampleRateHz: 16000 } };
const end = (turnId: string) => ({ type: "agent_end", turnId });
const repeat = (count: number, message: object) => Array.from({ length: count }, () => message);
const audio = (count: number) => repeat(count, { type: "tts_chunk", turnId: "t1", byteLength: 640 });
const tokens = (count: number) => repeat(count, { type: "agent_chunk", turnId: "t1", text: "x" });

const show = (messages: readonly unknown[]) => render(<EventLog record={recordFrom(messages)} />);
const rowTypes = () => screen.getAllByTestId("event-row").map((row) => row.getAttribute("data-type"));
const filterBy = (label: "turn" | "message type", value: string) =>
  fireEvent.change(screen.getByLabelText(`Filter by ${label}`), { target: { value } });

describe("EventLog", () => {
  it("teaches what will appear before anything is on the wire", () => {
    show([]);
    expectText("event-log-empty", /connect and speak/i, /payload one click away/i);
  });

  it("streams every event newest first", () => {
    show([READY, { type: "stt_output", turnId: "t1", transcript: "hello" }, { type: "turn_complete", turnId: "t1" }]);
    expect(rowTypes()).toEqual(["turn_complete", "stt_output", "ready"]);
  });

  it("renders a message type it has never heard of", () => {
    show([{ type: "cf_agent_identity", id: "abc" }, { type: "cf_agent_mcp_servers", servers: [] }]);
    expect(rowTypes()).toHaveLength(2);
    expect(screen.getByText("cf_agent_identity")).toBeInTheDocument();
  });

  it("hides per-frame noise behind a count, and reveals it on request", () => {
    show([
      { type: "stt_output", turnId: "t1", transcript: "hi" },
      ...audio(142),
      { type: "stt_chunk", turnId: "t1", transcript: "h" },
    ]);
    expect(rowTypes()).toHaveLength(1);
    expectText("per-frame-count", "142 audio frames, 1 partial transcripts hidden");
    expect(screen.getByTestId("per-frame-count")).not.toHaveTextContent(/tts_chunk/);

    fireEvent.click(screen.getByTestId("per-frame-toggle"));
    expect(rowTypes()).toHaveLength(144);
    expectText("per-frame-count", /shown$/);
  });

  it("filters to one turn", () => {
    show([READY, end("t1"), end("t2")]);
    filterBy("turn", "t2");
    expect(rowTypes()).toHaveLength(1);
    expectText("event-turn", "turn t2");

    filterBy("turn", "__session__");
    expect(rowTypes()[0]).toBe("ready");
  });

  it("filters to one type, and asking for a per-frame type overrides the default hide", () => {
    show([...tokens(1), ...audio(4)]);
    filterBy("message type", "tts_chunk");
    expect(rowTypes()).toHaveLength(4);
  });

  it("expands one event's payload as JSON", () => {
    show([{ type: "stt_output", turnId: "t1", transcript: "hello there" }]);
    expect(screen.queryByTestId("event-payload")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expectText("event-payload", /"transcript": "hello there"/);
  });

  it("copies the selected turn as JSON", () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show([READY, end("t1"), end("t2")]);

    expect(screen.getByTestId("copy-turn")).toBeDisabled();
    filterBy("turn", "t2");
    fireEvent.click(screen.getByTestId("copy-turn"));

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(JSON.parse(writeText.mock.calls[0]![0])).toMatchObject({
      turn: { turnId: "t2" },
      config: { sessionId: "s1", inputSampleRateHz: 16000 },
    });
    expectText("copy-turn", "Copied turn t2");
  });

  it("keeps the type filter across a reconnect, and drops the stale turn filter", () => {
    const { rerender } = show([{ type: "stt_output", turnId: "t1", transcript: "hi" }, ...tokens(1)]);
    filterBy("message type", "stt_output");
    filterBy("turn", "t1");
    expect(rowTypes()).toHaveLength(1);

    rerender(<EventLog record={recordFrom([{ type: "agent_chunk", turnId: "t9", text: "new" }])} />);
    expect(screen.getByLabelText("Filter by message type")).toHaveValue("stt_output");
    expect(screen.getByLabelText("Filter by turn")).toHaveValue("__all__");
    expect(screen.getByTestId("event-log-no-match")).toBeInTheDocument();
  });

  it("surfaces dropped entries rather than silently truncating", () => {
    render(<EventLog record={recordFrom(tokens(6), {}, { maxTurns: 50, maxEventsPerTurn: 4 })} />);
    expectText("event-log-dropped", /2 events/);
  });
});

describe("EventLog — review regressions", () => {
  it("suppresses agent_chunk, the second-largest noise source", () => {
    show(tokens(30));
    expectText("per-frame-count", /reply tokens/i);
  });

  it("does not list types that can never reach the record", () => {
    show([end("t1")]);
    expect(screen.queryByText(/keepalives|playback ticks/i)).not.toBeInTheDocument();
  });

  it("says entries are suppressed, not that nothing matched", () => {
    show(audio(5));
    expect(screen.getByTestId("event-log-all-suppressed")).toBeInTheDocument();
    expect(screen.queryByTestId("event-log-no-match")).not.toBeInTheDocument();
  });
});
