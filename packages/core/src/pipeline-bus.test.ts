import { afterEach, describe, it, expect, vi } from "vitest";
import {
  PipelineBusImpl,
  Route,
  SLOW_HANDLER_WARN_MS,
  VoiceAgentSession,
  type ModeSwitchRequestedPacket,
  type PipelineBus,
  type PipelineBusConfig,
  type SttResultPacket,
  type VoicePacket,
} from "./index.js";
import { collectPackets, pushPacket } from "./testing.js";
import { collectMetrics, settle } from "./test-helpers.js";

function pkt(kind: string, contextId = "ctx-1"): VoicePacket {
  return { kind, contextId, timestampMs: Date.now() };
}

async function withBus(
  config: PipelineBusConfig | undefined,
  fn: (bus: PipelineBusImpl) => void | Promise<void>,
): Promise<void> {
  const bus = new PipelineBusImpl(config);
  const running = bus.start();
  await settle(5);
  await fn(bus);
  await settle(20);
  bus.stop();
  await running;
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PipelineBusImpl", () => {
  describe("push and drain order", () => {
    it("drains Critical before Main before Background", async () => {
      const processed: string[] = [];
      await withBus(undefined, (bus) => {
        for (const kind of ["critical", "main", "bg"]) bus.on(kind, () => { processed.push(kind); });
        bus.push(Route.Background, pkt("bg"));
        bus.push(Route.Main, pkt("main"));
        bus.push(Route.Critical, pkt("critical"));
      });
      expect(processed).toEqual(["critical", "main", "bg"]);
    });

    it("delivers a burst of Critical packets", async () => {
      const handler = vi.fn();
      await withBus(undefined, (bus) => {
        bus.on("critical.event", handler);
        for (let i = 0; i < 5; i++) bus.push(Route.Critical, pkt("critical.event"));
      });
      expect(handler).toHaveBeenCalledTimes(5);
    });

    it("dispatches a Critical interrupt while a slow concurrent Main handler is still running (G10)", async () => {
      const timeline: string[] = [];
      const slow = gate();
      await withBus(undefined, async (bus) => {
        bus.on("eos.turn_complete", async () => {
          timeline.push("slow-start");
          await slow.opened;
          timeline.push("slow-end");
        }, { concurrent: true });
        bus.on("interrupt.detected", () => { timeline.push("interrupt-dispatched"); });

        bus.push(Route.Main, pkt("eos.turn_complete"));
        await settle(20);
        bus.push(Route.Critical, pkt("interrupt.detected"));
        await settle(80);
        expect(timeline).toEqual(["slow-start", "interrupt-dispatched"]);
        slow.open();
      });
      expect(timeline).toEqual(["slow-start", "interrupt-dispatched", "slow-end"]);
    });

    it("delivers the first sentence to TTS while LLM generation is still in flight (G10)", async () => {
      const timeline: string[] = [];
      const session = new VoiceAgentSession({ plugins: { bridge: {}, tts: {} } });
      session.registerPlugin("bridge", {
        async initialize(bus) {
          bus.on("eos.turn_complete", async ({ contextId }) => {
            const tokens = ["Hello", " there.", " How", " are", " you?", " done."];
            for (const text of tokens) {
              await settle(60);
              pushPacket(bus, "llm.delta", contextId, { text });
            }
            pushPacket(bus, "llm.done", contextId, { text: tokens.join("") });
            timeline.push("generation-end");
          }, { concurrent: true });
        },
        async close() {},
      });
      session.registerPlugin("tts", {
        async initialize(bus) {
          bus.on("tts.text", () => { timeline.push("tts.text"); });
        },
        async close() {},
      });
      await session.start();

      pushPacket(session.bus, "eos.turn_complete", "turn-1", { text: "what time is it", transcripts: [] });
      await settle(700);
      await session.close();

      expect(timeline).toContain("generation-end");
      expect(timeline[0]).toBe("tts.text");
    });
  });

  describe("capacity and overflow", () => {
    it("drops oldest Background on overflow", async () => {
      const dropped: string[] = [];
      let metrics: Array<[string, string]> = [];
      await withBus({ bgCapacity: 2, onBackgroundDrop: (d) => { dropped.push(d.contextId); } }, (bus) => {
        metrics = collectMetrics(bus);
        for (const id of ["id-1", "id-2", "id-3"]) bus.push(Route.Background, pkt("bg", id));
      });
      expect(dropped[0]).toBe("id-1");
      expect(metrics.map(([name]) => name)).toContain("pipeline.bus.background.dropped");
    });

    it("drops oldest Main on overflow without throwing", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const dropped: string[] = [];
      const dispatched: string[] = [];
      const main = gate();
      await withBus({ mainCapacity: 2, onMainDrop: (d) => { dropped.push(d.contextId); } }, async (bus) => {
        const metrics = collectMetrics(bus);
        bus.on("llm.delta", async (p) => {
          dispatched.push(p.contextId);
          await main.opened;
        }, { serial: true });
        bus.push(Route.Main, pkt("llm.delta", "pkt-1"));
        await settle(20);

        expect(() => {
          for (const id of ["pkt-2", "pkt-3", "pkt-4"]) bus.push(Route.Main, pkt("llm.delta", id));
        }).not.toThrow();
        expect(dropped).toEqual(["pkt-2"]);
        expect(errorSpy).toHaveBeenCalled();

        main.open();
        await settle(80);
        expect(metrics.map(([name]) => name)).toContain("pipeline.bus.main.dropped");
        expect(dispatched).toEqual(["pkt-1", "pkt-3", "pkt-4"]);

        bus.push(Route.Main, pkt("llm.delta", "pkt-recovery"));
        await settle(80);
        expect(dispatched).toContain("pkt-recovery");
      });
    });

    it("logs a Main overflow episode once, not per dropped packet", () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const onMainDrop = vi.fn();
      const bus = new PipelineBusImpl({ mainCapacity: 1, onMainDrop });

      bus.push(Route.Main, pkt("llm.delta", "seed"));
      for (let i = 0; i < 25; i += 1) bus.push(Route.Main, pkt("llm.delta", `flood-${String(i)}`));

      expect(onMainDrop).toHaveBeenCalledTimes(25);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it("Critical never overflows", async () => {
      const sent = Array.from({ length: 10_000 }, (_, i) => `c-${String(i)}`);
      const delivered: string[] = [];
      await withBus(undefined, async (bus) => {
        bus.on("critical.event", (p) => { delivered.push(p.contextId); });
        for (const contextId of sent) bus.push(Route.Critical, pkt("critical.event", contextId));
        await vi.waitFor(() => expect(delivered.length).toBe(sent.length));
      });
      expect(delivered).toEqual(sent);
    });
  });

  describe("handler registration", () => {
    it("fires every handler for the packet's kind and none for another kind", async () => {
      const [first, second, other] = [vi.fn(), vi.fn(), vi.fn()];
      await withBus(undefined, (bus) => {
        bus.on("test.event", first);
        bus.on("test.event", second);
        bus.on("other.event", other);
        bus.push(Route.Main, pkt("test.event"));
      });
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
    });

    it("unsubscribe removes handler", async () => {
      const handler = vi.fn();
      await withBus(undefined, (bus) => {
        bus.on("test.event", handler)();
        bus.push(Route.Main, pkt("test.event"));
      });
      expect(handler).not.toHaveBeenCalled();
    });

    it("a throwing handler pushes pipeline.error and does not stop other handlers", async () => {
      const [survivor, onError] = [vi.fn(), vi.fn()];
      await withBus(undefined, (bus) => {
        bus.on("test.event", () => { throw new Error("boom"); });
        bus.on("test.event", survivor);
        bus.on("pipeline.error", onError);
        bus.push(Route.Main, pkt("test.event"));
      });
      expect(onError).toHaveBeenCalled();
      expect(survivor).toHaveBeenCalledTimes(1);
    });
  });

  describe("allPackets", () => {
    it("publishes every pushed packet with its route", async () => {
      const bus = new PipelineBusImpl();
      const reader = bus.allPackets.getReader();
      bus.push(Route.Main, pkt("main.event", "main-1"));
      bus.push(Route.Critical, pkt("critical.event", "critical-1"));

      expect((await reader.read()).value).toMatchObject({
        route: Route.Main,
        packet: { kind: "main.event", contextId: "main-1" },
      });
      expect((await reader.read()).value).toMatchObject({
        route: Route.Critical,
        packet: { kind: "critical.event", contextId: "critical-1" },
      });
    });

    it("does not retain packets when no reader is attached (drop-on-unread)", async () => {
      const bus = new PipelineBusImpl();
      for (let i = 0; i < 1000; i++) bus.push(Route.Main, pkt("main.event", `n-${i}`));

      const reader = bus.allPackets.getReader();
      bus.push(Route.Main, pkt("main.event", "after-reader"));
      expect((await reader.read()).value).toMatchObject({ packet: { contextId: "after-reader" } });
    });
  });

  it("accepts an audio packet pushed on Route.Main without a Node `process` global", () => {
    vi.stubGlobal("process", undefined);
    try {
      const bus = new PipelineBusImpl();
      expect(() => bus.push(Route.Main, pkt("tts.audio"))).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a listener that takes its time", () => {
  const never = () => new Promise<void>(() => {});

  it.each([Route.Critical, Route.Main, Route.Background])(
    "holds up nobody else on route %s, even when it never finishes",
    async (route) => {
      const heard: string[] = [];
      await withBus(undefined, async (bus) => {
        bus.on("stuck", never, { serial: true });
        for (const kind of ["stuck", "next"]) bus.on(kind, (p) => { heard.push(`${kind} ${p.contextId}`); });
        bus.push(route, pkt("stuck", "a"), pkt("stuck", "b"), pkt("next", "c"));
        await settle(5);
      });
      expect(heard).toEqual(["stuck a", "stuck b", "next c"]);
    },
  );

  it("handles one packet at a time, in order, across every kind it listens to", async () => {
    const order: string[] = [];
    await withBus(undefined, async (bus) => {
      const listener = async (p: VoicePacket) => {
        order.push(`start ${p.contextId}`);
        await settle(p.contextId === "a" ? 20 : 1);
        order.push(`end ${p.contextId}`);
      };
      bus.on("text", listener, { serial: true });
      bus.on("done", listener, { serial: true });
      bus.push(Route.Main, pkt("text", "a"), pkt("done", "b"));
      await settle(60);
    });
    expect(order).toEqual(["start a", "end a", "start b", "end b"]);
  });

  it("goes on after it fails, and reports the failure", async () => {
    const saved: string[] = [];
    const errors: string[] = [];
    await withBus(undefined, async (bus) => {
      bus.on("pipeline.error", (p) => { errors.push(p.cause.message); });
      bus.on("turn", async (p: VoicePacket) => {
        await settle(1);
        if (p.contextId === "a") throw new Error("disk full");
        saved.push(p.contextId);
      }, { serial: true });
      bus.push(Route.Main, pkt("turn", "a"), pkt("turn", "b"));
      await settle(40);
    });
    expect(saved).toEqual(["b"]);
    expect(errors).toEqual(["disk full"]);
  });

  it("still gets what was waiting for it when the bus stops, but nothing after it unsubscribes", async () => {
    const first = gate();
    const saved: string[] = [];
    const bus = new PipelineBusImpl();
    void bus.start();
    const save = async (p: VoicePacket) => {
      saved.push(p.contextId);
      await first.opened;
    };
    bus.on("turn", save, { serial: true });
    const unsubscribe = bus.on("other", save, { serial: true });
    bus.push(Route.Main, pkt("turn", "a"), pkt("other", "b"), pkt("turn", "c"));
    await settle(5);
    unsubscribe();
    bus.stop();
    first.open();
    await settle(5);
    expect(saved).toEqual(["a", "c"]);
  });

  it("loses only its own oldest packets when it falls too far behind, and says so", async () => {
    const first = gate();
    const slow: string[] = [];
    const quick: string[] = [];
    await withBus({ mainCapacity: 2 }, async (bus) => {
      const metrics = collectMetrics(bus);
      bus.on("turn", async (p: VoicePacket) => {
        slow.push(p.contextId);
        await first.opened;
      }, { serial: true });
      bus.on("turn", (p: VoicePacket) => { quick.push(p.contextId); });
      for (const id of ["a", "b", "c", "d"]) {
        bus.push(Route.Main, pkt("turn", id));
        await settle(2);
      }
      first.open();
      await settle(20);
      expect(metrics).toContainEqual(["pipeline.bus.listener.dropped", "turn"]);
    });
    expect(quick).toEqual(["a", "b", "c", "d"]);
    expect(slow).toEqual(["a", "c", "d"]);
  });

  it.each([
    ["warns once when a listener computes past the threshold", SLOW_HANDLER_WARN_MS + 20, 1],
    ["stays silent for a quick one", 0, 0],
  ] as const)("%s", async (_name, busyMs, warnings) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await withBus(undefined, async (bus) => {
      bus.on("stt.result", () => {
        const until = Date.now() + busyMs;
        while (Date.now() < until);
      });
      bus.push(Route.Main, pkt("stt.result"), pkt("stt.result"));
      await settle(20);
    });
    expect(warn).toHaveBeenCalledTimes(warnings);
  });
});

describe("PipelineBus.on dispatch-mode contract (type-level)", () => {
  it("accepts a sync handler with no mode, and an async handler with exactly one mode", () => {
    const bus: PipelineBus = new PipelineBusImpl();
    const disposers = [
      bus.on("stt.result", () => {}),
      bus.on("stt.result", async () => {}, { concurrent: true }),
      bus.on("stt.result", async () => {}, { serial: true }),
      bus.on<SttResultPacket>("stt.result", async () => {}, { serial: true }),
    ];
    for (const dispose of disposers) expect(dispose).toBeTypeOf("function");
  });

  it("rejects a promise-returning handler with no mode or both modes — compile error, not a runtime throw", () => {
    const bus = new PipelineBusImpl();
    // @ts-expect-error
    bus.on("stt.result", async () => {});
    // @ts-expect-error
    bus.on("stt.result", () => Promise.resolve());
    // @ts-expect-error
    bus.on("mode.switch_requested", async () => {});
    // @ts-expect-error
    bus.on<ModeSwitchRequestedPacket>("mode.switch_requested", async () => {});
    // @ts-expect-error
    bus.on("stt.result", async () => {}, { concurrent: true, serial: true });

    const asInterface: PipelineBus = bus;
    // @ts-expect-error
    asInterface.on<SttResultPacket>("stt.result", async () => {});
    // @ts-expect-error
    asInterface.on("stt.result", async () => {});
    bus.push(Route.Main, pkt("stt.result"), pkt("mode.switch_requested"));
  });

  it("infers the packet type from the kind", () => {
    const bus = new PipelineBusImpl();
    bus.on("stt.result", (packet) => {
      packet.text satisfies string;
    });
    bus.on("acme.custom", (packet) => {
      packet satisfies VoicePacket;
      // @ts-expect-error
      packet.text satisfies string;
    });
  });
});
