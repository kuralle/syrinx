import { serveNodeTelephony, type NodeTransportOptions, type NodeTransportServer } from "./node-host.js";
import { SmartPbxProtocol, type SmartPbxStartPayload } from "./smartpbx-protocol.js";

export type { SmartPbxStartPayload } from "./smartpbx-protocol.js";

export interface SmartPbxMediaStreamServerOptions extends NodeTransportOptions {
  readonly contextId?: (start: SmartPbxStartPayload) => string;
}

export type SmartPbxMediaStreamServer = NodeTransportServer;

export function createSmartPbxMediaStreamServer(
  options: SmartPbxMediaStreamServerOptions,
): Promise<SmartPbxMediaStreamServer> {
  return serveNodeTelephony<SmartPbxStartPayload>(
    options,
    "/media-stream",
    (protocolOptions) => new SmartPbxProtocol(protocolOptions),
  );
}
