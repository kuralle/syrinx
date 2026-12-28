import { afterEach, describe, expect, it, vi } from "vitest";
import { PipelineBusImpl, callTransfer, type CallControl, type CarrierAnswer } from "@kuralle-syrinx/core";
import { createTransferDesk, type TransferDesk, type TransferDeskOptions } from "./transfer-desk.js";
import { wireCarrierControl } from "./wire-carrier-control.js";

const AUTH_TOKEN = "twilio-auth-token";
const DESK_URL = "https://voice.example.com/transfer";
const CALLER = { CallSid: "CAcaller" };
const PERSON = { CallSid: "CAperson", ParentCallSid: "CAcaller" };
const SUMMARY = "Dana wants a refund on order 4821 & is <upset>.";

const TWIML_LIMIT = 4000;

afterEach(() => {
  vi.useRealTimers();
});

function desk(options: Partial<TransferDeskOptions> = {}): TransferDesk {
  return createTransferDesk({ authToken: AUTH_TOKEN, url: DESK_URL, ...options });
}

async function transferTwiml(
  summary: string | undefined,
  { target = "+15551234567", ringSeconds }: { target?: string; ringSeconds?: number } = {},
): Promise<string> {
  const sent: string[] = [];
  let control: CallControl = {};
  wireCarrierControl(
    {
      bus: new PipelineBusImpl(),
      currentContextId: "turn-1",
      attachCallControl: (attached) => {
        control = attached;
        return () => undefined;
      },
    },
    [],
    {
      carrier: "twilio",
      getCallSid: () => CALLER.CallSid,
      credentials: { accountSid: "AC1", authToken: AUTH_TOKEN },
      transferDesk: { url: DESK_URL, ringSeconds },
      fetchImpl: async (_url, init) => {
        sent.push(new URLSearchParams(String(init?.body)).get("Twiml") ?? "");
        return new Response("{}");
      },
    },
  );
  const answer: CarrierAnswer | undefined = await control.transfer?.(callTransfer("turn-1", 1, "warm", target, summary));
  expect(answer).toBe("accepted");
  return sent[0] ?? "";
}

function attribute(twiml: string, name: string): string {
  const value = new RegExp(` ${name}="([^"]*)"`).exec(twiml)?.[1];
  if (value === undefined) throw new Error(`no ${name} in ${twiml}`);
  return value.replace(/&amp;/g, "&");
}

function post(target: TransferDesk, url: string, form: Record<string, string>): Promise<Response> {
  return target.handle(new Request(url, { method: "POST", body: new URLSearchParams(form) }));
}

async function follow(target: TransferDesk, url: string, form: Record<string, string>): Promise<string> {
  const response = await post(target, url, form);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/xml");
  return response.text();
}

describe("a warm transfer through the desk", () => {
  it("briefs the person in private, connects on 1 and ends the call afterwards", async () => {
    const twilio = desk();
    const dial = await transferTwiml(SUMMARY);
    expect(dial).toMatch(
      /^<Response><Dial timeout="25" answerOnBridge="true" action="[^"]+"><Number url="[^"]+">\+15551234567<\/Number><\/Dial><\/Response>$/,
    );
    expect(dial).not.toMatch(/Dana|refund|4821/);

    const briefing = await follow(twilio, attribute(dial, "url"), PERSON);
    expect(briefing.match(/Dana wants a refund on order 4821 &amp; is &lt;upset&gt;\./g)).toHaveLength(2);
    expect(briefing).toContain("Press 1 to take the call.");
    expect(briefing).toMatch(/<\/Gather><Hangup\/><\/Response>$/);
    const accept = attribute(briefing, "action");
    expect(accept).not.toMatch(/Dana|refund|4821/);

    expect(await follow(twilio, accept, { ...PERSON, Digits: "1" })).toBe("<Response></Response>");
    expect(
      await follow(twilio, attribute(dial, "action"), { ...CALLER, DialCallStatus: "completed", DialBridged: "true" }),
    ).toBe("<Response><Hangup/></Response>");
  });

  it("hangs up on a person who presses another key", async () => {
    const twilio = desk();
    const briefing = await follow(twilio, attribute(await transferTwiml(SUMMARY), "url"), PERSON);
    expect(await follow(twilio, attribute(briefing, "action"), { ...PERSON, Digits: "2" })).toBe(
      "<Response><Hangup/></Response>",
    );
  });

  it.each([
    ["no answer", "no-answer"],
    ["busy", "busy"],
    ["failed", "failed"],
    ["declined or voicemail", "completed"],
  ])("gives the caller back to the agent: %s", async (_case, DialCallStatus) => {
    const after = attribute(await transferTwiml(SUMMARY), "action");
    const outcome = { ...CALLER, DialCallStatus, DialBridged: "false" };
    expect(await follow(desk({ returnTo: "wss://voice.example.com/twilio" }), after, outcome)).toBe(
      "<Response><Say>Sorry, nobody could take your call.</Say>" +
        '<Connect><Stream url="wss://voice.example.com/twilio"/></Connect></Response>',
    );
    expect(await follow(desk({ returnTo: "https://voice.example.com/call?a=1&b=2" }), after, outcome)).toContain(
      '<Redirect method="POST">https://voice.example.com/call?a=1&amp;b=2</Redirect>',
    );
    expect(await follow(desk(), after, outcome)).toBe(
      "<Response><Say>Sorry, nobody could take your call.</Say><Hangup/></Response>",
    );
  });

  it("speaks the developer's words in the developer's language", async () => {
    const spanish = desk({ language: "es-ES", acceptPrompt: "Pulse 1.", unansweredMessage: "Nadie contesta." });
    const dial = await transferTwiml("Quiere un reembolso.");
    expect(await follow(spanish, attribute(dial, "url"), PERSON)).toContain(
      '<Say language="es-ES">Quiere un reembolso.</Say><Say language="es-ES">Pulse 1.</Say>',
    );
    expect(await follow(spanish, attribute(dial, "action"), { ...CALLER, DialBridged: "false" })).toContain(
      '<Say language="es-ES">Nadie contesta.</Say>',
    );
  });

  it("rings a SIP address for the time that the server sets", async () => {
    const dial = await transferTwiml(SUMMARY, { target: "sip:desk@example.com", ringSeconds: 40 });
    expect(dial).toContain('<Dial timeout="40"');
    expect(dial).toMatch(/<Sip url="[^"]+">sip:desk@example\.com<\/Sip>/);
  });

  it("asks for 1 even when there is no summary", async () => {
    const briefing = await follow(desk(), attribute(await transferTwiml(undefined), "url"), PERSON);
    expect(briefing).toMatch(/<Gather [^>]+><Say>Press 1 to take the call\.<\/Say><\/Gather>/);
  });
});

describe("the length of a briefing", () => {
  it.each([
    ["English", "a"],
    ["Sinhala", "ක"],
    ["emoji", "😀"],
  ])("keeps 600 characters of %s whole and under Twilio's limit", async (_case, character) => {
    const summary = character.repeat(600);
    const dial = await transferTwiml(summary);
    expect(dial.length).toBeLessThan(TWIML_LIMIT);
    expect(await follow(desk(), attribute(dial, "url"), PERSON)).toContain(`<Say>${summary}</Say>`);
  });

  it("cuts a longer summary after a whole word", async () => {
    const dial = await transferTwiml("refund ".repeat(200));
    expect(dial.length).toBeLessThan(TWIML_LIMIT);
    const spoken = /<Say>([^<]*)<\/Say>/.exec(await follow(desk(), attribute(dial, "url"), PERSON))?.[1] ?? "";
    expect(spoken).toMatch(/^(refund )+refund…$/);
    expect(spoken.length).toBeGreaterThan(570);
    expect(spoken.length).toBeLessThanOrEqual(600);
  });

  it("drops characters that would make the TwiML invalid", async () => {
    const dial = await transferTwiml("Order\u0000 4821\u0008\nurgent");
    expect(await follow(desk(), attribute(dial, "url"), PERSON)).toContain("<Say>Order 4821 urgent</Say>");
  });
});

describe("requests that the desk refuses", () => {
  const altered = (url: string): string => {
    const changed = new URL(url);
    const token = changed.searchParams.get("t") ?? "";
    changed.searchParams.set("t", `${token.slice(0, 40)}${token[40] === "A" ? "B" : "A"}${token.slice(41)}`);
    return changed.href;
  };

  it("answers 403 to a missing, made-up or altered token", async () => {
    const dial = await transferTwiml(SUMMARY);
    expect((await post(desk(), `${DESK_URL}/briefing`, PERSON)).status).toBe(403);
    expect((await post(desk(), `${DESK_URL}/briefing?t=made-up!`, PERSON)).status).toBe(403);
    expect((await post(desk(), altered(attribute(dial, "url")), PERSON)).status).toBe(403);
    expect((await post(desk(), altered(attribute(dial, "action")), CALLER)).status).toBe(403);
  });

  it("answers 403 to a token from another Twilio account or for another page", async () => {
    const dial = await transferTwiml(SUMMARY);
    const other = desk({ authToken: "another-token" });
    expect((await post(other, attribute(dial, "url"), PERSON)).status).toBe(403);
    const afterAsBriefing = attribute(dial, "action").replace("/after?", "/briefing?");
    expect((await post(desk(), afterAsBriefing, PERSON)).status).toBe(403);
  });

  it("answers 403 to a copied address that does not come with the call's id", async () => {
    const dial = await transferTwiml(SUMMARY);
    expect((await post(desk(), attribute(dial, "url"), {})).status).toBe(403);
    expect((await desk().handle(new Request(attribute(dial, "url")))).status).toBe(403);
    expect((await post(desk(), attribute(dial, "action"), { CallSid: "CAother" })).status).toBe(403);
  });

  it("forgets a briefing after 15 minutes but still ends a four-hour call", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dial = await transferTwiml(SUMMARY);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    expect((await post(desk(), attribute(dial, "url"), PERSON)).status).toBe(403);
    vi.setSystemTime(Date.now() + 4 * 3_600_000);
    const outcome = { ...CALLER, DialBridged: "true" };
    expect(await follow(desk(), attribute(dial, "action"), outcome)).toBe("<Response><Hangup/></Response>");
    vi.setSystemTime(Date.now() + 24 * 3_600_000);
    expect((await post(desk(), attribute(dial, "action"), outcome)).status).toBe(403);
  });

  it("answers 404 to any other page", async () => {
    expect((await post(desk(), `${DESK_URL}/other`, CALLER)).status).toBe(404);
  });

  it("does not start without an auth token or with an address that it cannot return to", () => {
    expect(() => desk({ authToken: "" })).toThrow("auth token");
    expect(() => desk({ returnTo: "ws://voice.example.com/twilio" })).toThrow("wss://");
  });
});
