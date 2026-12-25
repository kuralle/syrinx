import type { HedgedReasoner } from "./reasoner-hedge.js";
import type { RoutingReasoner } from "./reasoner-route.js";
import type { ComposedReasoner } from "./reasoner.js";
import type { createTalkerThinkerReasoner } from "./talker-thinker.js";

export type AssertComposedReasoner<T extends ComposedReasoner> = T;

type _HedgedReasonerIsComposed = AssertComposedReasoner<HedgedReasoner>;
type _RoutingReasonerIsComposed = AssertComposedReasoner<RoutingReasoner>;
type _TalkerThinkerReasonerIsComposed = AssertComposedReasoner<ReturnType<typeof createTalkerThinkerReasoner>>;

export function assertComposedReasoner(reasoner: ComposedReasoner): ComposedReasoner {
  return reasoner;
}
