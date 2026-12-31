export const LOCATION_HINT = "enam" satisfies DurableObjectLocationHint;

const SYRINX_VERSION = "10.0.0";

export function healthResponse(request: Request): Response {
  return new Response("ok", {
    headers: {
      "x-syrinx-colo": (request as Request & { cf?: { colo?: string } }).cf?.colo ?? "unknown",
      "x-syrinx-location-hint": LOCATION_HINT,
      "x-syrinx-version": SYRINX_VERSION,
    },
  });
}
