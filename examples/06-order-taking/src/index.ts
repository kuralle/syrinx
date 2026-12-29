import { getAgentByName, routeAgentRequest } from "agents";
import type { Env } from "./order-desk.js";
import { answerTwilio, callFromStreamPath } from "./phone.js";

export { OrderDesk, PhoneDesk } from "./order-desk.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/incoming-call" || pathname.startsWith("/phone/")) return phoneCall(request, env, pathname);
    if (!env.ACCESS_KEY || searchParams.get("key") !== env.ACCESS_KEY) {
      return new Response("Open the page with its access key.", { status: 401 });
    }
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
};

async function phoneCall(request: Request, env: Env, pathname: string): Promise<Response> {
  if (!env.TWILIO_AUTH_TOKEN) return new Response("Phone calls are not set up", { status: 404 });
  if (pathname === "/incoming-call") {
    if (request.method !== "POST") return new Response("Use POST", { status: 405 });
    const { response, call } = await answerTwilio(request, env.TWILIO_AUTH_TOKEN);
    if (call) await (await getAgentByName(env.PhoneDesk, call.id)).ringing(call.from);
    return response;
  }
  const callId = await callFromStreamPath(pathname, env.TWILIO_AUTH_TOKEN);
  if (!callId) return new Response("Forbidden", { status: 403 });
  return (await getAgentByName(env.PhoneDesk, callId)).fetch(request);
}
