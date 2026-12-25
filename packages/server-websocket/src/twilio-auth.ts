import { encodeBase64 } from "@kuralle-syrinx/core";

export async function validateTwilioSignature(args: {
  readonly authToken: string;
  readonly signature: string | null | undefined;
  readonly url: string;
  readonly params?: Record<string, string>;
}): Promise<boolean> {
  const { authToken, signature, url } = args;
  if (!authToken || !signature) return false;

  const params = args.params ?? {};
  let data = url;
  for (const key of Object.keys(params).sort()) {
    data += key + params[key];
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  const expected = encodeBase64(new Uint8Array(mac));
  return timingSafeEqual(expected, signature);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
