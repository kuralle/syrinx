import { routeAgentRequest } from "agents";
import type { Env } from "./front-desk.js";

export { FrontDesk } from "./front-desk.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!env.ACCESS_KEY || new URL(request.url).searchParams.get("key") !== env.ACCESS_KEY) {
      return new Response("Open the page with its access key.", { status: 401 });
    }
    return (await routeAgentRequest(request, env)) ?? new Response("Not found", { status: 404 });
  },
};
