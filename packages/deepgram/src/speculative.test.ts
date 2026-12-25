import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceAgentSession, type VoicePlugin } from "@kuralle-syrinx/core";
import { collectPackets } from "@kuralle-syrinx/core/testing";
import { DeepgramFluxSTTPlugin, DeepgramSTTPlugin } from "./index.js";
import { createProviderServer, waitUntil } from "./test-helpers.js";

const speculativeBridge: VoicePlugin = {
  speculative: true,
  initialize: async () => undefined,
  close: async () => undefined,
};

afterEach(() => vi.restoreAllMocks());

describe("speculative drafts with Deepgram", () => {
  it.each([
    ["Nova-3", () => new DeepgramSTTPlugin(), "/v1/listen", ["1"]],
    ["Flux", () => new DeepgramFluxSTTPlugin(), "/v2/listen", []],
  ])("%s", async (_model, createPlugin, path, unsupported) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const server = await createProviderServer(path);
    const session = new VoiceAgentSession({
      plugins: { stt: { api_key: "test", endpoint_url: server.endpointUrl, sample_rate: 16000 } },
      endpointingOwner: "provider_stt",
    });
    const metrics = collectPackets(session.bus, "metric.conversation");
    session.registerPlugin("stt", createPlugin());
    session.registerPlugin("bridge", speculativeBridge);
    await session.start();
    await waitUntil(() => server.sockets.length >= 1);
    await session.close();

    expect(metrics.filter(({ name }) => name === "speculative.unsupported_stt").map(({ value }) => value)).toEqual(
      unsupported,
    );
    expect(warn.mock.calls.filter(([message]) => String(message).includes("speculative"))).toHaveLength(
      unsupported.length,
    );
  });
});
