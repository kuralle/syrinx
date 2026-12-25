import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { expectText } from "@/test/test-helpers";

import { TextComposer } from "./TextComposer";

function show(mode: "text" | "voice", connected = true) {
  const onSend = vi.fn();
  const onModeChange = vi.fn();
  const composer = (next: "text" | "voice") => (
    <TextComposer
      mode={next}
      connected={connected}
      micActive={next === "voice"}
      onModeChange={onModeChange}
      onSend={onSend}
    />
  );
  const { rerender } = render(composer(mode));
  return { onSend, onModeChange, switchTo: (next: "text" | "voice") => rerender(composer(next)) };
}

const composerInput = () => screen.getByTestId<HTMLInputElement>("text-composer-input");

const submit = (text: string) => {
  fireEvent.change(composerInput(), { target: { value: text } });
  fireEvent.keyDown(composerInput(), { key: "Enter" });
};

describe("TextComposer", () => {
  it("sends on Enter and clears the composer", () => {
    const { onSend } = show("text");
    submit("book me a table");
    expect(onSend).toHaveBeenCalledWith("book me a table");
    expect(composerInput().value).toBe("");
  });

  it("does not send a blank turn", () => {
    const { onSend } = show("text");
    submit("   ");
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId("text-composer-send")).toBeDisabled();
  });

  it("is disabled while disconnected, and says so instead of failing silently", () => {
    const { onSend } = show("text", false);
    expect(composerInput()).toBeDisabled();
    expect(composerInput()).toHaveAttribute("placeholder", expect.stringMatching(/connect to send/i));
    expect(screen.getByTestId("text-composer-send")).toBeDisabled();

    fireEvent.keyDown(composerInput(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("states what text mode does not test, in plain language", () => {
    show("text");
    expectText(
      "text-mode-trade",
      /nothing transcribes you/i,
      /when you finished talking/i,
      /untested/i,
      /reply is still spoken/i,
    );
    const trade = screen.getByTestId("text-mode-trade");
    expect(trade).not.toHaveTextContent(/nothing speaks the reply/i);
    expect(trade).not.toHaveTextContent(/turn_complete|text_received|stt_output|eos\./);
  });

  it("shows whether the microphone is actually open", () => {
    const { switchTo } = show("voice");
    expectText("mic-status", /microphone on/i);
    switchTo("text");
    expectText("mic-status", /microphone off/i);
  });

  it("offers no composer in voice mode, and explains what text mode buys", () => {
    show("voice");
    expect(screen.queryByTestId("text-composer-input")).not.toBeInTheDocument();
    expectText("voice-mode-note", /switch to\s+text/i);
  });

  it("reports the mode it is in through the toggle", () => {
    const { onModeChange } = show("voice");
    expect(screen.getByTestId("mode-voice")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("mode-text")).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByTestId("mode-text"));
    expect(onModeChange).toHaveBeenCalledWith("text");
  });
});
