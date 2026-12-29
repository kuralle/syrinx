import { validateTwilioSignature } from "@kuralle-syrinx/server-websocket/edge-twilio";

const TICKET_PATH = "/phone";

export async function answerTwilio(request: Request, authToken: string): Promise<{ response: Response; call?: { id: string; from: string } }> {
  const params = Object.fromEntries([...(await request.formData())].map(([name, value]) => [name, String(value)]));
  const signature = request.headers.get("X-Twilio-Signature");
  const isTwilio = await validateTwilioSignature({ authToken, signature, url: request.url, params });
  if (!isTwilio || !params.CallSid) return { response: new Response("Forbidden", { status: 403 }) };
  const streamUrl = await phoneStreamUrl(new URL(request.url).host, params.CallSid, authToken);
  return {
    response: twiml(`<Connect><Stream url="${streamUrl}"/></Connect>`),
    call: { id: params.CallSid, from: params.From ?? "" },
  };
}

export const linesAreBusy = () => twiml("<Say>All our lines are busy. Please call again in a few minutes.</Say>");

const twiml = (verbs: string) => new Response(`<Response>${verbs}</Response>`, { headers: { "Content-Type": "text/xml; charset=utf-8" } });

async function phoneStreamUrl(host: string, callId: string, authToken: string): Promise<string> {
  const text = (value: string) => new TextEncoder().encode(value);
  const key = await crypto.subtle.importKey("raw", text(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, text(ticketText(callId)));
  const ticket = btoa(String.fromCharCode(...new Uint8Array(mac))).replaceAll("+", "-").replaceAll("/", "_");
  return `wss://${host}${TICKET_PATH}/${callId}/${ticket}`;
}

export async function callFromStreamPath(pathname: string, authToken: string): Promise<string | undefined> {
  const [, , callId = "", ticket = ""] = pathname.split("/");
  const signature = ticket.replaceAll("-", "+").replaceAll("_", "/");
  return (await validateTwilioSignature({ authToken, signature, url: ticketText(callId) })) ? callId : undefined;
}

const ticketText = (callId: string) => `stream:${callId}`;
