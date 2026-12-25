import type { HedgedReasoner } from "./reasoner-hedge.js";
import type { RoutingReasoner } from "./reasoner-route.js";
import type { ComposedReasoner } from "./reasoner.js";

export type AssertComposedReasoner<T extends ComposedReasoner> = T;

type _HedgedReasonerIsComposed = AssertComposedReasoner<HedgedReasoner>;
type _RoutingReasonerIsComposed = AssertComposedReasoner<RoutingReasoner>;

export function assertComposedReasoner(reasoner: ComposedReasoner): ComposedReasoner {
  return reasoner;
}
