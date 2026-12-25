import { describe, expect, it } from "vitest";

import { PipelineBusImpl } from "./pipeline-bus.js";
import type { Reasoner, ReasoningPart } from "./reasoner.js";
import { RoutingReasoner } from "./reasoner-route.js";
import {
  ControllableReasoner,
  ScriptedReasoner,
  ThrowingReasoner,
  collectMetrics,
  collectParts,
  reply,
  settle,
} from "./test-helpers.js";

function speculate(fast: Reasoner, deep: Reasoner, classify: () => string | Promise<string>) {
  const bus = new PipelineBusImpl();
  void bus.start();
  const metrics = collectMetrics(bus);
  const router = new RoutingReasoner({
    routes: [
      { id: "fast", reasoner: fast },
      { id: "deep", reasoner: deep },
    ],
    classify,
    speculateRouteId: "fast",
    bus,
    contextId: "ctx-1",
  });
  return { metrics, stream: collectParts(router) };
}

describe("RoutingReasoner", () => {
  it.each(["fast", "deep"])("classify routing — %s without speculation", async (selected) => {
    const routes = ["fast", "deep"].map((id) => ({ id, reasoner: new ScriptedReasoner(reply(id)) }));

    expect(await collectParts(new RoutingReasoner({ routes, classify: () => selected }))).toEqual(reply(selected));
    for (const { id, reasoner } of routes) expect(reasoner.calls).toBe(id === selected ? 1 : 0);
  });

  it("speculation kept (agree) — forwards client-message in order with text-delta", async () => {
    const [fast, deep] = [new ControllableReasoner(), new ControllableReasoner()];
    const parts: ReasoningPart[] = [
      { type: "text-delta", text: "here is " },
      { type: "client-message", payload: { card: "invoice" } },
      { type: "text-delta", text: "your invoice" },
      { type: "finish", reason: "stop", text: "here is your invoice" },
    ];

    const { stream, metrics } = speculate(fast, deep, () => "fast");
    fast.emit(...parts);

    expect(await stream).toEqual(parts);
    expect(fast.calls).toBe(1);
    expect(deep.calls).toBe(0);
    expect(metrics).toEqual([["route.selected", "fast"]]);
  });

  it.each<ReasoningPart>([
    { type: "text-delta", text: "must-not-forward" },
    { type: "client-message", payload: { card: "must-not-forward" } },
  ])("speculation discarded (disagree) — drops $type from the mispredicted route", async (leaked) => {
    const fast = new ControllableReasoner();
    const deepParts: ReasoningPart[] = [{ type: "client-message", payload: { card: "deep-route" } }, ...reply("deep")];
    const deep = new ScriptedReasoner(deepParts);
    let resolveClassify!: (id: string) => void;
    const classified = new Promise<string>((resolve) => {
      resolveClassify = resolve;
    });

    const { stream, metrics } = speculate(fast, deep, () => classified);
    await Promise.resolve();
    fast.emit(leaked);
    resolveClassify("deep");

    expect(await stream).toEqual(deepParts);
    expect(fast.signal?.aborted).toBe(true);
    expect(fast.calls).toBe(1);
    expect(deep.calls).toBe(1);
    expect(metrics).toEqual([["route.mispredict", "1"], ["route.selected", "deep"]]);
  });

  it("R8 passthrough — single route equals direct stream", async () => {
    const sole = new ScriptedReasoner(reply("only"));
    const router = new RoutingReasoner({ routes: [{ id: "only", reasoner: sole }], classify: () => "only" });

    const routed = await collectParts(router);
    expect(routed).toEqual(await collectParts(sole));
    expect(routed).toEqual(reply("only"));
  });

  it("unknown id — throws clear error", async () => {
    const router = new RoutingReasoner({
      routes: [{ id: "fast", reasoner: new ScriptedReasoner(reply("fast")) }],
      classify: () => "missing",
    });

    await expect(collectParts(router)).rejects.toThrow('RoutingReasoner: unknown route id "missing"');
  });

  it("mispredicted speculative route that throws must not cause an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { stream } = speculate(new ThrowingReasoner(), new ScriptedReasoner(reply("deep ok")), () => "deep");
      expect(await stream).toEqual(reply("deep ok"));
      await settle(50);
      expect(unhandled, `unhandled rejections: ${unhandled.map(String).join("; ")}`).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
