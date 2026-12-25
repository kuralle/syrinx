import type { HarnessStreamPart, Runtime } from "@kuralle-agents/core";
import { fromKuralleRuntime, type KuralleRuntimeLike } from "./from-kuralle.js";

declare const realRuntime: Runtime;
const asBridgeRuntime: KuralleRuntimeLike = realRuntime;

export const reasonerFromRealRuntime = fromKuralleRuntime(asBridgeRuntime, {
  sessionId: "compile-check-session",
});

type BridgedPartType =
  | "text-delta"
  | "tool-call"
  | "tool-result"
  | "error"
  | "paused"
  | "interactive"
  | "safety-blocked"
  | "done";

type _AssertTrue<T extends true> = T;
type _BridgedPartTypesStillExistUpstream = _AssertTrue<
  BridgedPartType extends HarnessStreamPart["type"] ? true : false
>;
