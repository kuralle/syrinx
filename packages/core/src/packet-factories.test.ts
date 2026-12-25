import { describe, expect, it } from "vitest";

import { callTransfer, dtmfSend, injectMessage, sttReconfigure } from "./packet-factories.js";

const base = { contextId: "ctx", timestampMs: 1000 };

describe("injectMessage", () => {
  it("keeps speak as the omitted default and carries context mode when requested", () => {
    const packet = { kind: "inject.message", ...base, text: "say this" };
    expect(injectMessage("ctx", 1000, "say this")).toEqual(packet);
    expect(injectMessage("ctx", 1000, "say this", "context")).toEqual({ ...packet, mode: "context" });
  });
});

describe("sttReconfigure", () => {
  it("returns an stt.reconfigure packet with the partial", () => {
    const partial = { keyterms: ["account number"], endpointingMs: 120 };
    expect(sttReconfigure("ctx", 1000, partial)).toEqual({ kind: "stt.reconfigure", ...base, partial });
  });
});

describe("dtmfSend", () => {
  it("accepts digits with pause syntax", () => {
    expect(dtmfSend("ctx", 1000, "1w2W9*#")).toEqual({ kind: "dtmf.send", ...base, digits: "1w2W9*#" });
  });

  it.each(["12a", ""])("rejects invalid digits %j", (digits) => {
    expect(() => dtmfSend("ctx", 1, digits)).toThrow(/Invalid dtmf.send/);
  });
});

describe("callTransfer", () => {
  it("builds warm/cold/sip_refer packets", () => {
    expect(callTransfer("ctx", 1000, "warm", "+15551234567", "billing")).toEqual({
      kind: "call.transfer",
      ...base,
      mode: "warm",
      target: "+15551234567",
      summary: "billing",
    });
    expect(callTransfer("ctx", 2, "cold", "sip:x@y").summary).toBeUndefined();
    expect(callTransfer("ctx", 2, "sip_refer", "sip:agent@pbx").mode).toBe("sip_refer");
  });

  it("rejects empty target", () => {
    expect(() => callTransfer("ctx", 1, "cold", "  ")).toThrow(/target/);
  });
});
