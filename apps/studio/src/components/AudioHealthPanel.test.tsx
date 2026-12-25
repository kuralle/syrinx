import { render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import type { MicFailureKind } from "@/lib/audio-health";
import { expectText } from "@/test/test-helpers";

import { AudioHealthPanel } from "./AudioHealthPanel";

type Props = ComponentProps<typeof AudioHealthPanel>;

const HEALTHY: Props = {
  mode: "voice",
  serverAudioBytes: 1_000,
  framesReceived: 20,
  peakLevel: 0.4,
  playbackState: "running",
  turnCount: 1,
};
const LOST = { serverAudioBytes: 108_000, framesReceived: 0, peakLevel: 0 };
const SILENT = { serverAudioBytes: 0, framesReceived: 0, peakLevel: 0 };
const ARRIVING_SILENT = { framesReceived: 42, peakLevel: 0 };

const show = (props: Partial<Props> = {}) => render(<AudioHealthPanel {...HEALTHY} {...props} />);
const mic = (kind: MicFailureKind, detail = "boom") => ({ micFailure: { kind, detail } });
const distinctTexts = (testId: string) => new Set(screen.getAllByTestId(testId).map((element) => element.textContent));

describe("AudioHealthPanel", () => {
  it("shows nothing when sound is going in and out fine", () => {
    expect(show().container).toBeEmptyDOMElement();
  });

  it("gives a denied microphone the browser-permission recovery path", () => {
    show(mic("denied"));
    expect(screen.getByTestId("mic-failure")).toHaveAttribute("data-kind", "denied");
    expectText("mic-failure-problem", /blocked from using the microphone/i);
    expectText("mic-failure-recovery", /address bar/i, /set Microphone to Allow/i, /reload/i);
  });

  it("gives no-device a device instruction, not a permission one", () => {
    show(mic("no-device"));
    expectText("mic-failure-problem", /no microphone is attached/i);
    expectText("mic-failure-recovery", /plug in a microphone/i);
    expect(screen.getByTestId("mic-failure-recovery")).not.toHaveTextContent(/address bar/i);
  });

  it("gives device-in-use a close-the-other-app instruction", () => {
    show(mic("in-use"));
    expectText("mic-failure-problem", /something else is holding/i);
    expectText("mic-failure-recovery", /close whatever is holding it/i);
  });

  it("names no cause it does not know, and shows what the browser said", () => {
    show(mic("unknown", "hardware went away"));
    expectText("mic-failure-recovery", /did not name a cause/i);
    expectText("mic-failure-detail", "hardware went away");
  });

  it("gives the three microphone problems three different recoveries", () => {
    for (const kind of ["denied", "no-device", "in-use"] as const) show(mic(kind));
    expect(distinctTexts("mic-failure-recovery").size).toBe(3);
  });

  it("keeps text mode on offer with no microphone at all", () => {
    const onModeChange = vi.fn();
    show({ ...mic("denied"), onModeChange });
    expectText("mic-failure-text-mode", /needs no microphone/i);
    screen.getByRole("button", { name: /switch to text/i }).click();
    expect(onModeChange).toHaveBeenCalledWith("text");
  });

  it("does not offer to switch to text when already in text mode", () => {
    show({ ...mic("denied"), mode: "text", onModeChange: vi.fn() });
    expect(screen.getByTestId("mic-failure-text-mode")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /switch to text/i })).not.toBeInTheDocument();
  });

  it("distinguishes speech that never arrived from silence, and shows the pair it measured", () => {
    show(LOST);
    expect(screen.getByTestId("audio-output-condition")).toHaveAttribute("data-condition", "not-reaching-page");
    expectText("audio-output-problem", /never arrived here/i);
    expectText("audio-output-explanation", /broken downlink/i, /not a quiet agent/i);
    expectText("audio-output-counts", "108000 bytes reported sent, 0 frames received");
  });

  it("calls real upstream silence silence, with a different message", () => {
    show(SILENT);
    expect(screen.getByTestId("audio-output-condition")).toHaveAttribute("data-condition", "silent");
    expectText("audio-output-problem", /has not produced any speech/i);
    expectText("audio-output-explanation", /real silence upstream/i, /not a playback problem/i);
  });

  it("distinguishes frames that arrive carrying nothing but silence", () => {
    show(ARRIVING_SILENT);
    expect(screen.getByTestId("audio-output-condition")).toHaveAttribute("data-condition", "arriving-silent");
    expectText("audio-output-explanation", /sample rate it declared/i);
  });

  it("offers the user gesture that suspended playback actually needs", () => {
    const onResumePlayback = vi.fn();
    show({ playbackState: "suspended", onResumePlayback });
    expectText("audio-output-problem", /playback is paused/i);
    screen.getByTestId("resume-playback").click();
    expect(onResumePlayback).toHaveBeenCalled();
  });

  it("gives the output conditions four different problem statements", () => {
    for (const props of [LOST, SILENT, ARRIVING_SILENT, { playbackState: "suspended" as const }]) show(props);
    expect(distinctTexts("audio-output-problem").size).toBe(4);
  });

  it("reports a microphone problem and an output problem at the same time", () => {
    show({ ...mic("denied"), ...LOST });
    expect(screen.getByTestId("mic-failure")).toBeInTheDocument();
    expect(screen.getByTestId("audio-output-condition")).toBeInTheDocument();
  });
});
