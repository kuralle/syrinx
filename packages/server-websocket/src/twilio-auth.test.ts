import { expect, it } from "vitest";
import { validateTwilioSignature } from "./twilio-auth.js";

const VALID_SIGNATURE = "GvWf1cFY/Q7PnoempGyD5oXAezc=";

it.each([
  ["accepts a correct signature", {}, true],
  ["rejects a tampered signature", { signature: `AAAA${VALID_SIGNATURE.slice(4)}` }, false],
  ["rejects a wrong auth token", { authToken: "wrong" }, false],
  ["rejects a missing signature", { signature: null }, false],
])("validateTwilioSignature %s", async (_case, overrides, valid) => {
  expect(await validateTwilioSignature({
    authToken: "12345",
    signature: VALID_SIGNATURE,
    url: "https://mycompany.com/myapp.php?foo=1&bar=2",
    params: {
      CallSid: "CA1234567890ABCDE",
      Caller: "+14158675310",
      Digits: "1234",
      From: "+14158675310",
      To: "+18005551212",
    },
    ...overrides,
  })).toBe(valid);
});
