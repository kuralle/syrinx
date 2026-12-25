import { describe, it, expect } from "vitest";
import {
  PipelineBusImpl,
  Route,
  type ModeSwitchRequestedPacket,
  type PipelineBus,
  type SttResultPacket,
  type VoicePacket,
} from "./index.js";

function packet(kind: string): VoicePacket {
  return { kind, contextId: "t", timestampMs: 0 } as unknown as VoicePacket;
}

describe("PipelineBus.on dispatch-mode contract (type-level)", () => {
  it("accepts a sync handler with no mode", () => {
    const bus = new PipelineBusImpl();
    const dispose = bus.on("stt.result", () => {});
    expect(typeof dispose).toBe("function");
  });

  it("accepts an async handler with { concurrent: true }", () => {
    const bus = new PipelineBusImpl();
    const dispose = bus.on("stt.result", async () => {}, { concurrent: true });
    expect(typeof dispose).toBe("function");
  });

  it("accepts an async handler with { serial: true }", () => {
    const bus = new PipelineBusImpl();
    const dispose = bus.on("stt.result", async () => {}, { serial: true });
    expect(typeof dispose).toBe("function");
  });

  it("rejects an async handler with no mode — compile error, not a runtime throw", () => {
    const bus = new PipelineBusImpl();
    // @ts-expect-error
    bus.on("stt.result", async () => {});
    bus.push(Route.Main, packet("stt.result"));
  });

  it("rejects a plain (non-async) promise-returning handler with no mode — the shape only the compiler can see", () => {
    const bus = new PipelineBusImpl();
    // @ts-expect-error
    bus.on("stt.result", () => Promise.resolve());
    bus.push(Route.Main, packet("stt.result"));
  });

  it("rejects an async handler for mode.switch_requested with no mode", () => {
    const bus = new PipelineBusImpl();
    // @ts-expect-error
    bus.on("mode.switch_requested", async () => {});
    bus.push(Route.Main, packet("mode.switch_requested"));
  });

  it("rejects an async handler with no mode when the packet type is passed explicitly", () => {
    const bus = new PipelineBusImpl();
    // @ts-expect-error
    bus.on<ModeSwitchRequestedPacket>("mode.switch_requested", async () => {});
    bus.push(Route.Main, packet("mode.switch_requested"));
  });

  it("applies the same contract through the PipelineBus interface", () => {
    const bus: PipelineBus = new PipelineBusImpl();
    // @ts-expect-error
    bus.on<SttResultPacket>("stt.result", async () => {});
    // @ts-expect-error
    bus.on("stt.result", async () => {});
    bus.on<SttResultPacket>("stt.result", async () => {}, { serial: true });
    bus.push(Route.Main, packet("stt.result"));
  });

  it("infers the packet type from the kind", () => {
    const bus = new PipelineBusImpl();
    bus.on("stt.result", (pkt) => {
      pkt.text satisfies string;
    });
    bus.on("acme.custom", (pkt) => {
      pkt satisfies VoicePacket;
      // @ts-expect-error
      pkt.text satisfies string;
    });
  });

  it("rejects { concurrent: true, serial: true } — the two modes are mutually exclusive", () => {
    const bus = new PipelineBusImpl();
    // @ts-expect-error
    bus.on("stt.result", async () => {}, { concurrent: true, serial: true });
    bus.push(Route.Main, packet("stt.result"));
  });
});
