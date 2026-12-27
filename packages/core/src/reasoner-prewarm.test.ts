import { describe, expect, it, vi } from "vitest";

import { VoiceAgentSession } from "./index.js";
import { assertComposedReasoner } from "./reasoner-composed.guard.js";
import { HedgedReasoner } from "./reasoner-hedge.js";
import { RoutingReasoner } from "./reasoner-route.js";
import type { Reasoner, ReasoningPart } from "./reasoner.js";
import { createTalkerThinkerReasoner } from "./talker-thinker.js";
import { collectMetrics } from "./test-helpers.js";

function leaf(prewarm = vi.fn(async () => {})) {
  return { prewarm, stream: async function* (): AsyncGenerator<ReasoningPart> {} };
}

function hedge(primary: Reasoner, backup: Reasoner): HedgedReasoner {
  return new HedgedReasoner({ primary, backup, hedgeAfterMs: 50 });
}

function route(fast: Reasoner, deep: Reasoner): RoutingReasoner {
  const routes = [
    { id: "fast", reasoner: fast },
    { id: "deep", reasoner: deep },
  ];
  return new RoutingReasoner({ routes, classify: () => "fast" });
}

describe("Reasoner.prewarm capability contract", () => {
  it("compile guard: wrappers satisfy ComposedReasoner", () => {
    const hedged = hedge(leaf(), leaf());
    const router = route(hedged, leaf());
    expect(assertComposedReasoner(hedged)).toBe(hedged);
    expect(assertComposedReasoner(router)).toBe(router);
  });

  it("RoutingReasoner(HedgedReasoner(a,b)) with three leaf reasoners each receive prewarm exactly once", async () => {
    const [primary, backup, routeLeaf] = [leaf(), leaf(), leaf()];

    await route(hedge(primary, backup), routeLeaf).prewarm({ sessionId: "sess-1" });

    for (const { prewarm } of [primary, backup, routeLeaf]) {
      expect(prewarm.mock.calls).toEqual([[{ sessionId: "sess-1" }]]);
    }
  });

  it("one route prewarm rejecting does not prevent the others", async () => {
    const [primary, backup] = [leaf(), leaf()];
    const rejector = leaf(vi.fn(async () => {
      throw new Error("warm failed");
    }));

    await expect(route(hedge(primary, backup), rejector).prewarm({ sessionId: "sess-2" })).resolves.toBeUndefined();
    expect(primary.prewarm).toHaveBeenCalledTimes(1);
    expect(backup.prewarm).toHaveBeenCalledTimes(1);
  });

  it("wrappers pass the caller's words so far to every reasoner that can prepare", async () => {
    const heard: string[] = [];
    const preparing = (name: string): Reasoner => ({
      ...leaf(),
      prepare: async (userTextSoFar) => void heard.push(`${name}: ${userTextSoFar}`),
    });
    const talkerThinker = createTalkerThinkerReasoner({ talker: preparing("talker"), thinker: preparing("thinker") });

    await route(hedge(preparing("primary"), preparing("backup")), talkerThinker).prepare("what are the fees");

    expect(heard.sort()).toEqual(["backup", "primary", "talker", "thinker"].map((name) => `${name}: what are the fees`));
    await expect(hedge(leaf(), leaf()).prepare("hi")).resolves.toBeUndefined();
  });

  it("reasoner without prewarm is a no-op for wrapper prewarm", async () => {
    const { stream } = leaf();
    await expect(hedge({ stream }, { stream }).prewarm({ sessionId: "sess-4" })).resolves.toBeUndefined();
  });
});

describe("VoiceAgentSession.prewarm reasoner chain", () => {
  it("emits prewarm.failed when plugin prewarm rejects", async () => {
    const session = new VoiceAgentSession({ plugins: { bridge: {} } });
    session.registerPlugin("bridge", {
      async initialize() {},
      async close() {},
      prewarm: async () => {
        throw new Error("warm failed");
      },
    });
    const metrics = collectMetrics(session.bus);
    await session.start();
    await session.prewarm();
    expect(metrics).toContainEqual(["prewarm.failed", "bridge"]);
    await session.close();
  });
});
