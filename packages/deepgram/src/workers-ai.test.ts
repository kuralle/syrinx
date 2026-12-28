import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createProviderServer, startBus, waitFor } from "./test-helpers.js";
import { workersAi, type WorkersAiStage } from "./workers-ai.js";

interface Run {
  readonly model: string;
  readonly input: Record<string, unknown>;
}

async function start(create: (ai: ReturnType<typeof workersAi>) => WorkersAiStage, status = 101) {
  const server = await createProviderServer("/ai");
  const runs: Run[] = [];
  const { plugin, config } = create(
    workersAi({
      run: async (model, input) => {
        runs.push({ model, input });
        if (status !== 101) return { status, webSocket: null };
        const socket = new WebSocket(server.endpointUrl);
        await new Promise((resolve) => socket.once("open", resolve));
        return { status, webSocket: Object.assign(socket, { accept: () => undefined }) };
      },
    }),
  );
  const { bus } = startBus(plugin);
  return { bus, runs, server, ready: plugin.initialize(bus, config) };
}

describe("workersAi", () => {
  it.each<[string, (ai: ReturnType<typeof workersAi>) => WorkersAiStage, Run]>([
    ["Nova", (ai) => ai.nova({ keyterm: "Rosewood" }), { model: "@cf/deepgram/nova-3", input: { keyterm: "Rosewood", sample_rate: "16000" } }],
    ["Flux", (ai) => ai.flux({ eot_threshold: 0.8 }), { model: "@cf/deepgram/flux", input: { eot_threshold: "0.8", encoding: "linear16" } }],
    ["Aura 2", (ai) => ai.aura({ model: "aura-2-thalia-en" }), { model: "@cf/deepgram/aura-2-en", input: { speaker: "thalia", container: "none" } }],
    ["Aura 2 in Spanish", (ai) => ai.aura({ model: "aura-2-celeste-es" }), { model: "@cf/deepgram/aura-2-es", input: { speaker: "celeste" } }],
    ["Aura 1 by default, which is always faster than speech", (ai) => ai.aura(), { model: "@cf/deepgram/aura-1", input: { speaker: "luna", container: "none" } }],
  ])("opens %s through the AI binding, without a key", async (_name, create, expected) => {
    const { runs, ready } = await start(create);
    await ready;
    expect(runs).toEqual([{ model: expected.model, input: expect.objectContaining(expected.input) }]);
    expect(runs[0]?.input).not.toHaveProperty("model");
  });

  it("carries audio and transcripts over the socket that Workers AI opened", async () => {
    const { bus, server, ready } = await start((ai) => ai.flux());
    const finals: unknown[] = [];
    bus.on("stt.result", (packet) => finals.push(packet));
    await ready;
    server.sockets[0]?.send(JSON.stringify({ type: "TurnInfo", event: "EndOfTurn", transcript: "Book a visit." }));
    await waitFor(finals);
    expect(finals).toEqual([expect.objectContaining({ text: "Book a visit." })]);
  });

  it.each<[string, (ai: ReturnType<typeof workersAi>) => WorkersAiStage, string]>([
    ["a model that Workers AI does not host", (ai) => ai.nova({ model: "nova-2" }), 'does not host the Deepgram model "nova-2"'],
    ["more key terms than Workers AI accepts", (ai) => ai.flux({ keyterm: ["Rosewood", "Invisalign"] }), "accepts one keyterm"],
  ])("refuses %s", async (_name, create, message) => {
    const { ready } = await start(create);
    await expect(ready).rejects.toThrow(message);
  });
});
