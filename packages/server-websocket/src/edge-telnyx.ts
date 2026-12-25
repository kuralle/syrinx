import type { ManagedSocket } from "@kuralle-syrinx/ws";
import type { WorkersDurableObjectWebSocketContext } from "@kuralle-syrinx/ws/workers";
import { runConnection } from "./connection.js";
import {
  edgeTelephonyConnection,
  upgradeEdgeSocket,
  type EdgeTelephonyOptions,
  type EdgeUpgrade,
} from "./edge-host.js";
import type { TelnyxCodec, TelnyxStartPayload } from "./telnyx-codec.js";
import { TelnyxProtocol, type TelnyxControlOptions } from "./telnyx-protocol.js";

export type { TelnyxControlOptions } from "./telnyx-protocol.js";

export interface TelnyxEdgeWebSocketOptions extends EdgeTelephonyOptions, TelnyxControlOptions {
  readonly bidirectionalCodec?: TelnyxCodec;
}

export type TelnyxEdgeWebSocketUpgrade = EdgeUpgrade;

export function createTelnyxEdgeWebSocketUpgrade(
  request: Request,
  options: TelnyxEdgeWebSocketOptions,
  ctx?: WorkersDurableObjectWebSocketContext,
): TelnyxEdgeWebSocketUpgrade {
  return upgradeEdgeSocket((socket) => runTelnyxEdgeWebSocketConnection(socket, request, options), ctx);
}

export async function runTelnyxEdgeWebSocketConnection(
  socket: ManagedSocket,
  request: Request,
  options: TelnyxEdgeWebSocketOptions,
): Promise<void> {
  const { limits, protocolOptions } = edgeTelephonyConnection<TelnyxStartPayload>(socket, request, options);
  const { sessionStore, scheduler } = options;
  await runConnection(
    { socket, limits, sessionStore, scheduler, timerPrefix: "voice.edge.telnyx" },
    new TelnyxProtocol({ ...options, ...protocolOptions }),
    () => options.createSession(request),
  );
}
