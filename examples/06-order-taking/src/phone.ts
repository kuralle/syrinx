const TICKET_PATH = "/phone";

export async function answerTwilio(request: Request, authToken: string): Promise<{ response: Response; call?: { id: string; from: string } }> {
  const form = Object.fromEntries([...(await request.formData())].map(([name, value]) => [name, String(value)]));
  const signed = request.url + Object.keys(form).sort().map((name) => name + (form[name] ?? "")).join("");
  const isTwilio = await verify(authToken, signed, request.headers.get("X-Twilio-Signature") ?? "");
  if (!isTwilio || !form.CallSid) return { response: new Response("Forbidden", { status: 403 }) };
  const streamUrl = await phoneStreamUrl(new URL(request.url).host, form.CallSid, authToken);
  const twiml = `<Response><Connect><Stream url="${streamUrl}"/></Connect></Response>`;
  return {
    response: new Response(twiml, { headers: { "Content-Type": "text/xml; charset=utf-8" } }),
    call: { id: form.CallSid, from: form.From ?? "" },
  };
}

async function phoneStreamUrl(host: string, callId: string, authToken: string): Promise<string> {
  const ticket = (await sign(authToken, ticketText(callId))).replaceAll("+", "-").replaceAll("/", "_");
  return `wss://${host}${TICKET_PATH}/${callId}/${ticket}`;
}

export async function callFromStreamPath(pathname: string, authToken: string): Promise<string | undefined> {
  const [, , callId = "", ticket = ""] = pathname.split("/");
  return (await verify(authToken, ticketText(callId), ticket.replaceAll("-", "+").replaceAll("_", "/"))) ? callId : undefined;
}

const ticketText = (callId: string) => `stream:${callId}`;

const keyOf = (secret: string) =>
  crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign", "verify"]);

async function sign(secret: string, text: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await keyOf(secret), new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

async function verify(secret: string, text: string, signature: string): Promise<boolean> {
  try {
    const bytes = Uint8Array.from(atob(signature), (character) => character.charCodeAt(0));
    return await crypto.subtle.verify("HMAC", await keyOf(secret), bytes, new TextEncoder().encode(text));
  } catch {
    return false;
  }
}
