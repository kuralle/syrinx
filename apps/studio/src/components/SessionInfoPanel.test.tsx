import { emptySessionRecord } from "@kuralle-syrinx/browser-client/record";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectText, recordFrom } from "@/test/test-helpers";

import { SessionInfoPanel } from "./SessionInfoPanel";

const AUDIO = { inputSampleRateHz: 16_000, outputSampleRateHz: 24_000, encoding: "pcm_s16le", channels: 1 };
const FULL_READY = {
  sessionId: "cf-session-1",
  resumed: false,
  resumeWindowMs: 30_000,
  audio: { ...AUDIO, supportedInputCodecs: ["pcm_s16le"], binaryEnvelope: "syrinx.audio.v2", rawBinaryInput: true },
};

const show = (ready: object) =>
  render(<SessionInfoPanel record={recordFrom([{ type: "ready", ...ready }], { wsUrl: "wss://worker.test/ws" })} />);

describe("SessionInfoPanel", () => {
  it("says the server has not described the session yet, rather than a table of blanks", () => {
    render(<SessionInfoPanel record={emptySessionRecord({ wsUrl: "ws://127.0.0.1:4173/ws" })} />);
    expectText("session-info-waiting", /not described this session yet/i);
    expect(screen.queryByTestId("session-info")).not.toBeInTheDocument();
  });

  it("renders every value the ready message carried", () => {
    show(FULL_READY);
    expectText("session-info-sessionId", "cf-session-1");
    expectText("session-info-target", "wss://worker.test/ws");
    expectText("session-info-inputSampleRateHz", "16000 Hz");
    expectText("session-info-outputSampleRateHz", "24000 Hz");
    expectText("session-info-encoding", "pcm_s16le");
    expectText("session-info-binaryEnvelope", "syrinx.audio.v2");
    expectText("session-info-rawBinaryInput", "yes");
    expectText("session-info-resumeWindowMs", "30.00s");
  });

  it("marks a field the server never sent as not stated, not as a value", () => {
    show({ sessionId: "s1", audio: AUDIO });
    const row = screen.getByTestId("session-info-resumeWindowMs");
    expect(row).toHaveAttribute("data-stated", "false");
    expect(row).toHaveTextContent(/not stated by this server/i);
    expect(row).not.toHaveTextContent("0");
    expect(screen.getByTestId("session-info-binaryEnvelope")).toHaveAttribute("data-stated", "false");
  });

  it("shows a stated `false` as an answer, not as an absence", () => {
    show({ sessionId: "s1", audio: { ...AUDIO, rawBinaryInput: false } });
    expect(screen.getByTestId("session-info-rawBinaryInput")).toHaveAttribute("data-stated", "true");
    expectText("session-info-rawBinaryInput", "no");
  });

  it("is read-only — nothing here is editable", () => {
    const { container } = show(FULL_READY);
    expect(container.querySelectorAll("input, select, textarea, button")).toHaveLength(0);
  });
});
