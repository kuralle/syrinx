import { describe, expect, it, vi } from "vitest";
import type { CallTransferPacket } from "@kuralle-syrinx/core";
import {
  buildTelnyxSendDtmf,
  buildTelnyxTransfer,
  buildTwilioSendDigits,
  buildTwilioTransfer,
  dispatchTelnyxCommand,
  dispatchTwilioCommand,
  resolveTransferSummary,
  type FetchLike,
} from "./carrier-commands.js";

describe("DTMF commands", () => {
  it("maps digits + pause syntax into Twilio SendDigits and TwiML Play", () => {
    expect(buildTwilioSendDigits("CAxxx", { digits: "1w2W9*#" })).toMatchObject({
      carrier: "twilio",
      path: "/Calls/CAxxx.json",
      form: { SendDigits: "1w2W9*#" },
      twiml: '<Response><Play digits="1w2W9*#"/></Response>',
    });
  });

  it("URL-encodes the Twilio call SID in the path", () => {
    expect(buildTwilioSendDigits("CA/special", { digits: "0" }).path).toBe("/Calls/CA%2Fspecial.json");
  });

  it("builds Telnyx send_dtmf payload with pause letters retained", () => {
    const cmd = buildTelnyxSendDtmf("v3:abc", { digits: "9w0W#" }, { durationMillis: 250 });
    expect(cmd.carrier).toBe("telnyx");
    expect(cmd.path).toBe("/v2/calls/v3%3Aabc/actions/send_dtmf");
    expect(cmd.json).toEqual({ digits: "9w0W#", duration_millis: 250 });
  });
});

describe("buildTwilioTransfer", () => {
  it.each([
    ["cold transfer dials E.164", "cold", "+15551234567", "<Dial>+15551234567</Dial>"],
    ["sip_refer still uses Dial/Sip (not raw REFER) for answer-rate", "sip_refer", "sip:agent@example.com",
      "<Dial><Sip>sip:agent@example.com</Sip></Dial>"],
  ] as const)("%s", (_case, mode, target, dial) => {
    const cmd = buildTwilioTransfer("CAcall", { mode, target });
    expect(cmd.twiml).toBe(`<Response>${dial}</Response>`);
    expect(cmd.form.Twiml).toBe(cmd.twiml);
  });

  it("never writes the summary of a warm transfer into the TwiML", () => {
    const cmd = buildTwilioTransfer("CAcall", { mode: "warm", target: "+15557654321", summary: "Caller asked about billing" });
    expect(cmd.form.Twiml).toBe("<Response><Dial>+15557654321</Dial></Response>");
  });

  it("redirectUrl mode posts Url instead of inline Twiml", () => {
    const redirectUrl = "https://example.com/twiml";
    const cmd = buildTwilioTransfer("CAcall", { mode: "cold", target: "+15550001111" }, { redirectUrl });
    expect(cmd.form).toEqual({ Url: redirectUrl, Method: "POST" });
  });
});

describe("buildTelnyxTransfer", () => {
  it.each([
    ["cold", "+15551234567"],
    ["sip_refer", "sip:desk@pbx.example"],
  ] as const)("%s transfer posts to Call Control transfer action", (mode, target) => {
    const cmd = buildTelnyxTransfer("v3:id", { mode, target });
    expect(cmd.path).toBe("/v2/calls/v3%3Aid/actions/transfer");
    expect(cmd.json.to).toBe(target);
    expect(cmd.json.client_state).toBeUndefined();
  });

  it("limits how long the phone rings and plays a recording to the person who answers", () => {
    const cmd = buildTelnyxTransfer(
      "v3:id",
      { mode: "cold", target: "+15551234567" },
      { ringSeconds: 20, audioUrl: "https://example.com/incoming.mp3" },
    );
    expect(cmd.json).toEqual({
      to: "+15551234567",
      timeout_secs: 20,
      audio_url: "https://example.com/incoming.mp3",
    });
  });

  it("warm transfer encodes summary into client_state", () => {
    const summary = "Needs refund help";
    const cmd = buildTelnyxTransfer("v3:id", { mode: "warm", target: "+15550001111", summary });
    expect(cmd.summary).toBe(summary);
    expect(cmd.json.client_state).toMatch(/^[\w-]+$/);
    expect(JSON.parse(Buffer.from(cmd.json.client_state!, "base64url").toString())).toEqual({ summary, mode: "warm" });
  });
});

describe("resolveTransferSummary (warm seam)", () => {
  const transfer = (mode: CallTransferPacket["mode"], summary?: string): CallTransferPacket =>
    ({ kind: "call.transfer", contextId: "c1", timestampMs: 1, mode, target: "+1555", summary });

  it("uses packet.summary when provided", async () => {
    expect(await resolveTransferSummary(transfer("warm", "from packet"))).toBe("from packet");
  });

  it("calls injectable summarizer when warm and summary missing", async () => {
    const summarizer = vi.fn(async () => "from seam");
    expect(await resolveTransferSummary(transfer("warm"), summarizer)).toBe("from seam");
    expect(summarizer).toHaveBeenCalledWith({ contextId: "c1", target: "+1555" });
  });

  it("does not call summarizer for cold transfer", async () => {
    const summarizer = vi.fn(async () => "nope");
    expect(await resolveTransferSummary(transfer("cold"), summarizer)).toBeUndefined();
    expect(summarizer).not.toHaveBeenCalled();
  });
});

describe("dispatch via fetch (mockable, no live carrier)", () => {
  const carrierFetch = () => vi.fn<FetchLike>(async () => new Response("{}", { status: 200 }));

  it("dispatchTwilioCommand posts form body with Basic auth", async () => {
    const fetchImpl = carrierFetch();
    const cmd = buildTwilioSendDigits("CAsid", { digits: "12" });
    await dispatchTwilioCommand({ accountSid: "ACacct", authToken: "secret" }, cmd, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/2010-04-01/Accounts/ACacct/Calls/CAsid.json"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: expect.stringMatching(/^Basic /),
          "Content-Type": "application/x-www-form-urlencoded",
        }),
        body: "SendDigits=12",
      }),
    );
  });

  it("dispatchTelnyxCommand posts JSON with Bearer auth", async () => {
    const fetchImpl = carrierFetch();
    const cmd = buildTelnyxTransfer("v3:x", { mode: "cold", target: "+1555" });
    await dispatchTelnyxCommand({ apiKey: "KEY" }, cmd, fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.telnyx.com/v2/calls/v3%3Ax/actions/transfer");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer KEY", "Content-Type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({ to: "+1555" });
  });
});
