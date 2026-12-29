import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { answerTwilio, callFromStreamPath } from "../src/phone.js";

const TOKEN = "twilio-auth-token";
const URL_OF_WEBHOOK = "https://shop.example.com/incoming-call";
const FORM = { CallSid: "CA123", From: "+15550001111" };
const SIGNATURE = createHmac("sha1", TOKEN).update(`${URL_OF_WEBHOOK}CallSidCA123From+15550001111`).digest("base64");

const webhook = (signature: string) =>
  new Request(URL_OF_WEBHOOK, { method: "POST", headers: { "X-Twilio-Signature": signature }, body: new URLSearchParams(FORM) });

describe("a phone call", () => {
  it("connects the audio to an address that only this call may open", async () => {
    const { response, call } = await answerTwilio(webhook(SIGNATURE), TOKEN);
    expect(call).toEqual({ id: "CA123", from: "+15550001111" });
    const [, address = ""] = (await response.text()).split("wss://shop.example.com").flatMap((text) => text.split('"/>'));
    expect(await callFromStreamPath(address, TOKEN)).toBe("CA123");
    expect(await callFromStreamPath(address.replace("CA123", "CA124"), TOKEN)).toBeUndefined();
  });

  it("is refused without Twilio's signature", async () => {
    const { response, call } = await answerTwilio(webhook("bm90IHR3aWxpbw=="), TOKEN);
    expect(response.status).toBe(403);
    expect(call).toBeUndefined();
  });
});
