import type { InteractionDecision, InteractionObservation, InteractionPolicy } from "../interaction-policy.js";

export class DeferInteractionPolicy implements InteractionPolicy {
  observe(_obs: InteractionObservation): readonly InteractionDecision[] {
    return [];
  }
  reset(_contextId: string): void {}
}