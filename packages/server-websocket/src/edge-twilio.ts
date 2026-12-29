import type { ManagedSocket } from "@kuralle-syrinx/ws";
import type { WorkersDurableObjectWebSocketContext } from "@kuralle-syrinx/ws/workers";
import { runConnection } from "./connection.js";
import {
  edgeTelephonyConnection,
  upgradeEdgeSocket,
  type EdgeTelephonyOptions,
  type EdgeUpgrade,
} from "./edge-host.js";
import { TwilioProtocol, type TwilioControlOptions, type TwilioStartPayload } from "./twilio-protocol.js";

export { validateTwilioSignature } from "./twilio-auth.js";
export type { TwilioControlOptions } from "./twilio-protocol.js";
export {
  createTransferDesk,
  type TransferDesk,
  type TransferDeskLink,
  type TransferDeskOptions,
} from "./transfer-desk.js";

export interface TwilioEdgeWebSocketOptions extends EdgeTelephonyOptions, TwilioControlOptions {}

export type TwilioEdgeWebSocketUpgrade = EdgeUpgrade;

export function createTwilioEdgeWebSocketUpgrade(
  request: Request,
  options: TwilioEdgeWebSocketOptions,
  ctx?: WorkersDurableObjectWebSocketContext,
): TwilioEdgeWebSocketUpgrade {
  return upgradeEdgeSocket((socket) => runTwilioEdgeWebSocketConnection(socket, request, options), ctx);
}

export async function runTwilioEdgeWebSocketConnection(
  socket: ManagedSocket,
  request: Request,
  options: TwilioEdgeWebSocketOptions,
): Promise<void> {
  const { limits, protocolOptions } = edgeTelephonyConnection<TwilioStartPayload>(socket, request, options);
  const { sessionStore, scheduler } = options;
  await runConnection(
    { socket, limits, sessionStore, scheduler, timerPrefix: "voice.edge.twilio" },
    new TwilioProtocol({ ...options, ...protocolOptions }),
    () => options.createSession(request),
  );
}
