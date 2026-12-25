import type { EndOfSpeechPacket, PipelineBus, UserTurnCommittedPacket } from "@kuralle-syrinx/core";

export function onUserTurnEnd(
  bus: PipelineBus,
  handler: (turn: { readonly contextId: string; readonly text: string }) => void,
): () => void {
  let endpointedContextId: string | null = null;
  let committedExchangeId: string | null = null;
  const disposers = [
    bus.on<EndOfSpeechPacket>("eos.turn_complete", (pkt) => {
      endpointedContextId = pkt.contextId;
      handler(pkt);
    }),
    bus.on<UserTurnCommittedPacket>("user.turn_committed", (pkt) => {
      if (pkt.contextId === endpointedContextId || pkt.exchangeId === committedExchangeId) return;
      committedExchangeId = pkt.exchangeId;
      handler(pkt);
    }),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
