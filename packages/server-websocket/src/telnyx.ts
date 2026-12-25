import { serveNodeTelephony, type NodeTransportOptions, type NodeTransportServer } from "./node-host.js";
import type { TelnyxCodec, TelnyxStartPayload } from "./telnyx-codec.js";
import { TelnyxProtocol, type TelnyxControlOptions } from "./telnyx-protocol.js";
import { positiveInteger } from "./transport-helpers.js";

export type { TelnyxCodec, TelnyxStartPayload } from "./telnyx-codec.js";
export { validateTelnyxStart, defaultTelnyxContextId } from "./telnyx-codec.js";

export interface TelnyxMediaStreamServerOptions extends NodeTransportOptions, TelnyxControlOptions {
  readonly contextId?: (start: TelnyxStartPayload) => string;
  readonly bidirectionalCodec?: TelnyxCodec;
  readonly maxInboundReorderFrames?: number;
}

export type TelnyxMediaStreamServer = NodeTransportServer;

export function createTelnyxMediaStreamServer(
  options: TelnyxMediaStreamServerOptions,
): Promise<TelnyxMediaStreamServer> {
  return serveNodeTelephony<TelnyxStartPayload>(
    options,
    "/telnyx",
    (protocolOptions) =>
      new TelnyxProtocol({
        ...options,
        ...protocolOptions,
        bidirectionalCodec: options.bidirectionalCodec ?? "PCMU",
        maxInboundReorderFrames: positiveInteger(options.maxInboundReorderFrames) ?? undefined,
      }),
  );
}
