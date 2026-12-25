import { serveNodeTelephony, type NodeTransportOptions, type NodeTransportServer } from "./node-host.js";
import { positiveInteger } from "./transport-helpers.js";
import { TwilioProtocol, type TwilioControlOptions, type TwilioStartPayload } from "./twilio-protocol.js";

export type { TwilioStartPayload } from "./twilio-protocol.js";

export interface TwilioMediaStreamServerOptions extends NodeTransportOptions, TwilioControlOptions {
  readonly contextId?: (start: TwilioStartPayload) => string;
  readonly twilioSampleRateHz?: number;
}

export type TwilioMediaStreamServer = NodeTransportServer;

export function createTwilioMediaStreamServer(
  options: TwilioMediaStreamServerOptions,
): Promise<TwilioMediaStreamServer> {
  const twilioSampleRateHz = positiveInteger(options.twilioSampleRateHz) ?? undefined;
  return serveNodeTelephony<TwilioStartPayload>(
    options,
    "/twilio",
    (protocolOptions) => new TwilioProtocol({ ...options, ...protocolOptions, twilioSampleRateHz }),
  );
}
