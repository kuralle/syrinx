import { afterEach, describe, expect, it, vi } from "vitest";
import { PipelineBusImpl, Route, callTransfer, dtmfSend, type CallControl } from "@kuralle-syrinx/core";
import { collectPackets } from "@kuralle-syrinx/core/testing";
import type { FetchLike } from "./carrier-commands.js";
import {
  wireCarrierControl,
  type CarrierControlOptions,
  type TelnyxCarrierControlOptions,
  type TwilioCarrierControlOptions,
} from "./wire-carrier-control.js";

interface CarrierCall {
  readonly url: string;
  readonly body: string;
}

const buses: PipelineBusImpl[] = [];

afterEach(() => {
  vi.useRealTimers();
  buses.splice(0).forEach((bus) => bus.stop());
});

function wire(options: CarrierControlOptions) {
  const bus = new PipelineBusImpl();
  buses.push(bus);
  const metrics = collectPackets(bus, "metric.conversation");
  let control: CallControl = {};
  const disposers: Array<() => void> = [];
  wireCarrierControl(
    {
      bus,
      currentContextId: "turn-1",
      attachCallControl: (attached) => {
        control = attached;
        return () => {
          control = {};
        };
      },
    },
    disposers,
    options,
  );
  void bus.start();
  return {
    bus,
    control: () => control,
    close: () => disposers.forEach((dispose) => dispose()),
    metricNames: () => metrics.map(({ name }) => name),
  };
}

function carrier(...answers: Array<number | Error>) {
  const calls: CarrierCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, body: String(init?.body) });
    const answer = answers.shift() ?? 200;
    if (answer instanceof Error) throw answer;
    return new Response("{}", { status: answer });
  };
  return { calls, fetchImpl };
}

const twilio = (options: Partial<TwilioCarrierControlOptions> = {}): TwilioCarrierControlOptions => ({
  carrier: "twilio",
  getCallSid: () => "CA1",
  credentials: { accountSid: "AC1", authToken: "secret" },
  ...options,
});

const telnyx = (options: Partial<TelnyxCarrierControlOptions> = {}): TelnyxCarrierControlOptions => ({
  carrier: "telnyx",
  getCallControlId: () => "cc1",
  credentials: { apiKey: "KEY" },
  ...options,
});

const TRANSFER = callTransfer("turn-1", 1, "cold", "+15551234567");

const twimlOf = ({ body }: CarrierCall): string => new URLSearchParams(body).get("Twiml") ?? "";
const actionOf = ({ url }: CarrierCall): string => url.slice(url.lastIndexOf("/") + 1);

describe("what the carrier answered", () => {
  it.each([
    ["accepted", 200],
    ["refused", 404],
    ["refused", 422],
  ])("is %s for HTTP %i", async (answer, status) => {
    const { fetchImpl } = carrier(status, status);
    await expect(wire(twilio({ fetchImpl })).control().transfer?.(TRANSFER)).resolves.toBe(answer);
    await expect(wire(telnyx({ fetchImpl })).control().transfer?.(TRANSFER)).resolves.toBe(answer);
  });

  it.each([
    ["the carrier answers 503", 503],
    ["the connection drops", new Error("socket hang up")],
  ])("is unknown when %s", async (_case, answer) => {
    const { fetchImpl } = carrier(answer, answer);
    await expect(wire(twilio({ fetchImpl })).control().transfer?.(TRANSFER)).rejects.toThrow();
    await expect(wire(telnyx({ fetchImpl })).control().hangUp?.()).rejects.toThrow();
  });

  it.each([
    ["credentials", { credentials: undefined }, "no_credentials"],
    ["a call id", { getCallSid: () => undefined }, "missing_call_handle"],
  ])("is refused without %s", async (_case, missing, metric) => {
    const { calls, fetchImpl } = carrier();
    const { control, metricNames } = wire(twilio({ fetchImpl, rescue: { say: "Sorry." }, ...missing }));
    await expect(control().transfer?.(TRANSFER)).resolves.toBe("refused");
    await expect(control().rescue?.()).resolves.toBe("refused");
    expect(calls).toEqual([]);
    await vi.waitFor(() =>
      expect(metricNames()).toEqual(
        expect.arrayContaining([`carrier.transfer.${metric}`, `carrier.rescue.${metric}`]),
      ),
    );
  });
});

describe("what a call can do", () => {
  it("lets Telnyx hang up only with credentials and a call id", async () => {
    const { calls, fetchImpl } = carrier();
    let callId: string | undefined;
    const { control } = wire(telnyx({ fetchImpl, getCallControlId: () => callId }));
    expect(control().hangUp).toBeUndefined();
    callId = "cc1";
    await expect(control().hangUp?.()).resolves.toBe("accepted");
    expect(calls).toEqual([{ url: "https://api.telnyx.com/v2/calls/cc1/actions/hangup", body: "{}" }]);
    expect(wire(telnyx({ credentials: undefined })).control().hangUp).toBeUndefined();
  });

  it("offers no hang-up on Twilio and no rescue unless one is set", () => {
    expect(wire(twilio()).control().hangUp).toBeUndefined();
    expect(wire(twilio()).control().rescue).toBeUndefined();
    expect(wire(telnyx()).control().rescue).toBeUndefined();
  });

  it("passes on when the caller has heard everything", async () => {
    const whenHeard = vi.fn(async () => undefined);
    await wire(twilio({ whenHeard })).control().whenHeard?.();
    expect(whenHeard).toHaveBeenCalledOnce();
  });

  it("leaves transfers to the session and still sends touch-tones from the bus", async () => {
    const { calls, fetchImpl } = carrier();
    const { bus } = wire(telnyx({ fetchImpl }));
    bus.push(Route.Main, TRANSFER);
    bus.push(Route.Main, dtmfSend("turn-1", 1, "12"));
    await vi.waitFor(() => expect(calls.map(actionOf)).toEqual(["send_dtmf"]));
  });

  it("gives up call control when the connection closes", () => {
    const { control, close } = wire(twilio());
    expect(control().transfer).toBeDefined();
    close();
    expect(control().transfer).toBeUndefined();
  });
});

describe("transfers", () => {
  it("still transfers when the summary cannot be written", async () => {
    const { calls, fetchImpl } = carrier();
    const { control, metricNames } = wire(
      telnyx({ fetchImpl, warmSummarizer: () => Promise.reject(new Error("model is down")) }),
    );
    await expect(control().transfer?.(callTransfer("turn-1", 1, "warm", "+15551234567"))).resolves.toBe("accepted");
    expect(calls.map(({ body }) => JSON.parse(body))).toEqual([{ to: "+15551234567" }]);
    await vi.waitFor(() => expect(metricNames()).toContain("carrier.transfer.summary_failed"));
  });

  it("sends the Telnyx ring limit and the recording", async () => {
    const { calls, fetchImpl } = carrier();
    const { control } = wire(
      telnyx({ fetchImpl, transferRingSeconds: 20, transferAudioUrl: "https://example.com/incoming.mp3" }),
    );
    await control().transfer?.(TRANSFER);
    expect(JSON.parse(calls[0]!.body)).toEqual({
      to: "+15551234567",
      timeout_secs: 20,
      audio_url: "https://example.com/incoming.mp3",
    });
  });
});

describe("rescue", () => {
  it.each([
    [
      { say: "Sorry <we> & you.", transferTo: "+15550001111" },
      "<Say>Sorry &lt;we&gt; &amp; you.</Say><Dial>+15550001111</Dial>",
    ],
    [{ say: "Lo sentimos.", language: "es-ES" }, '<Say language="es-ES">Lo sentimos.</Say><Hangup/>'],
    [{ transferTo: "sip:desk@example.com" }, "<Dial><Sip>sip:desk@example.com</Sip></Dial>"],
  ])("replaces the Twilio call with %o", async (rescue, twiml) => {
    const { calls, fetchImpl } = carrier();
    await expect(wire(twilio({ fetchImpl, rescue })).control().rescue?.()).resolves.toBe("accepted");
    expect(calls.map(twimlOf)).toEqual([`<Response>${twiml}</Response>`]);
  });

  it.each([
    [{ say: "Sorry, please hold.", transferTo: "+15550001111" }, "transfer"],
    [{ say: "Sorry, please call again." }, "hangup"],
  ])("lets Telnyx finish speaking before the %o command", async (rescue, next) => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = carrier();
    const answer = wire(telnyx({ fetchImpl, rescue })).control().rescue?.();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls.map(actionOf)).toEqual(["speak"]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ payload: rescue.say, voice: "female", language: "en-US" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls.map(actionOf)).toEqual(["speak", next]);
    await expect(answer).resolves.toBe("accepted");
  });

  it.each([
    ["refuses", 422],
    ["does not answer", new Error("timeout")],
  ])("transfers at once when Telnyx %s the speech", async (_case, speakAnswer) => {
    const { calls, fetchImpl } = carrier(speakAnswer, 200);
    const rescue = { say: "Sorry, please hold.", transferTo: "+15550001111" };
    await expect(wire(telnyx({ fetchImpl, rescue })).control().rescue?.()).resolves.toBe("accepted");
    expect(calls.map(actionOf)).toEqual(["speak", "transfer"]);
  });
});
