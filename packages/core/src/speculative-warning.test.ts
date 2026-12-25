import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceAgentSession, type EndpointingCapability, type VoicePlugin } from "./index.js";
import { collectPackets } from "./testing.js";

const plugin = (fields: Partial<VoicePlugin> = {}): VoicePlugin => ({
  initialize: async () => undefined,
  close: async () => undefined,
  ...fields,
});

const NOVA: EndpointingCapability = { owner: "provider_stt", disableConfig: { emit_eos_on_final: false } };
const FLUX: EndpointingCapability = { ...NOVA, supportsSpeculative: true };
const SMART_TURN: EndpointingCapability = { owner: "smart_turn", supportsSpeculative: true };

async function startCall(
  endpointingOwner: "provider_stt" | "smart_turn",
  speculative: boolean,
  finalizers: Record<string, EndpointingCapability>,
) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const session = new VoiceAgentSession({ plugins: {}, endpointingOwner });
  const metrics = collectPackets(session.bus, "metric.conversation");
  session.registerPlugin("bridge", plugin({ speculative }));
  for (const [name, endpointingCapability] of Object.entries(finalizers)) {
    session.registerPlugin(name, plugin({ endpointingCapability }));
  }
  await session.start();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await session.close();
  return {
    warnings: warn.mock.calls.map(([message]) => String(message)),
    metrics: metrics.filter(({ name }) => name === "speculative.unsupported_stt").map(({ value }) => value),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("speculative startup check", () => {
  it.each([
    ["the STT never signals an early end of turn", { stt: NOVA }],
    ["the smart-turn plugin that could signal one is not in charge", { stt: NOVA, eos: SMART_TURN }],
  ])("warns once when %s", async (_case, finalizers) => {
    const { warnings, metrics } = await startCall("provider_stt", true, finalizers);
    expect(warnings).toEqual([expect.stringContaining("speculative")]);
    expect(metrics).toEqual(["1"]);
  });

  it.each([
    ["the STT signals early ends of turn", "provider_stt", true, { stt: FLUX }],
    ["the smart-turn plugin signals them", "smart_turn", true, { stt: NOVA, eos: SMART_TURN }],
    ["speculation is off", "provider_stt", false, { stt: NOVA }],
  ] as const)("stays quiet when %s", async (_case, owner, speculative, finalizers) => {
    expect(await startCall(owner, speculative, finalizers)).toEqual({ warnings: [], metrics: [] });
  });
});
