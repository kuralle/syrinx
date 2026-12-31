import { describe, expect, it } from "vitest";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

import { DeepgramFluxSTTPlugin } from "./flux.js";
import { createProviderServer, delay, startBus, waitUntil } from "./test-helpers.js";

function turnInfo(event: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "TurnInfo",
    event,
    turn_index: 0,
    audio_window_start: 0,
    audio_window_end: 0.6,
    transcript: "",
    words: [],
    end_of_turn_confidence: 0.5,
    ...extra,
  });
}

async function startFlux(config: Record<string, unknown> = {}) {
  const server = await createProviderServer("/v2/listen");
  const plugin = new DeepgramFluxSTTPlugin();
  const { bus, stop } = startBus(plugin);
  await plugin.initialize(bus, {
    api_key: "test",
    endpoint_url: server.endpointUrl,
    sample_rate: 16000,
    ...config,
  });
  await waitUntil(() => server.sockets.length >= 1);
  pushPacket(bus, "stt.audio", "turn-1", { audio: new Uint8Array(320) });
  await delay(20);
  return { bus, plugin, stop, server, socket: server.sockets[0]! };
}

describe("DeepgramFluxSTTPlugin", () => {
  it.each<[string, Record<string, unknown>, string[], string[]]>([
    [
      "connects with Flux params and forwards keyterm + eager threshold",
      { eot_threshold: 0.85, eager_eot_threshold: 0.4, eot_timeout_ms: 7000, keyterm: ["Syrinx"] },
      [
        "model=flux-general-en",
        "encoding=linear16",
        "sample_rate=16000",
        "eot_threshold=0.85",
        "eager_eot_threshold=0.4",
        "eot_timeout_ms=7000",
        "keyterm=Syrinx",
      ],
      [],
    ],
    [
      "omits eager_eot_threshold by default (eager mode is opt-in)",
      {},
      ["eot_threshold=0.7"],
      ["eager_eot_threshold="],
    ],
    [
      "merges query_params into the Flux listen URL",
      { query_params: { profanity_filter: true, tag: "flux-prod" } },
      ["encoding=linear16", "eot_threshold=0.7", "profanity_filter=true", "tag=flux-prod"],
      [],
    ],
    [
      "forwards language_hint as a repeatable query param",
      { language_hint: ["en", "es"] },
      ["language_hint=en", "language_hint=es"],
      [],
    ],
  ])("%s", async (_name, config, present, absent) => {
    const { server } = await startFlux(config);
    for (const param of present) expect(server.urls[0]).toContain(param);
    for (const param of absent) expect(server.urls[0]).not.toContain(param);
  });

  it("declares and requests an overridden encoding", async () => {
    const { server, plugin } = await startFlux({ encoding: "mulaw", sample_rate: 8000 });
    expect(plugin.audioCapabilities).toEqual({
      supportedInputFormats: [{ encoding: "mulaw", sampleRateHz: 8000, channels: 1 }],
    });
    expect(server.urls[0]).toContain("encoding=mulaw");
  });

  it("reconfigure sends a Flux Configure control message with only the supplied fields", async () => {
    const { server, plugin, stop } = await startFlux({ keyterm: ["Syrinx"] });
    const before = server.control.length;
    plugin.reconfigure({ keyterms: ["account number", "Syrinx"], eotThreshold: 0.85, eotTimeoutMs: 3000 });
    await waitUntil(() => server.control.length >= before + 1);
    const sent = server.control.slice(before);
    await stop();

    expect(sent).toEqual([
      {
        type: "Configure",
        thresholds: { eot_threshold: 0.85, eot_timeout_ms: 3000 },
        keyterms: ["account number", "Syrinx"],
      },
    ]);
  });

  it.each([
    ["linear16", 0, 320],
    ["mulaw", 0xff, 160],
    ["alaw", 0xd5, 160],
  ])("holds the connection open with %s silence, because Flux refuses KeepAlive messages", async (encoding, silentByte, bytes) => {
    const { server, stop } = await startFlux({ encoding, sample_rate: 8000 });
    await waitUntil(() => server.audio.length >= 2, 400);
    await stop();
    expect(server.audio[1]).toEqual(new Uint8Array(bytes).fill(silentByte));
    expect(server.control.map((message) => JSON.stringify(message)).join()).not.toContain("KeepAlive");
  });

  it("surfaces ConfigureSuccess / ConfigureFailure acks as metrics", async () => {
    const { bus, socket } = await startFlux();
    const metrics = collectPackets(bus, "metric.conversation");
    socket.send(JSON.stringify({ type: "ConfigureSuccess", keyterms: ["account number"] }));
    await waitUntil(() => metrics.length >= 1);
    socket.send(JSON.stringify({ type: "ConfigureFailure", code: "INVALID_THRESHOLD", description: "bad" }));
    await waitUntil(() => metrics.length >= 2);

    const names = metrics.map((metric) => metric.name);
    expect(names).toContain("stt.flux.configure_success");
    expect(names).toContain("stt.flux.configure_failure");
  });

  describe("a word that Flux hears without opening a turn", () => {
    async function heardIn(noiseGuess: string) {
      const { bus, socket } = await startFlux();
      const turns = collectPackets(bus, "eos.turn_complete");
      const say = async (event: string, transcript: string) => {
        socket.send(turnInfo(event, { transcript, words: transcript.split(" ").filter(Boolean).map((word) => ({ word, confidence: 0.99 })) }));
        await delay(20);
      };
      await say("Update", noiseGuess);
      return { bus, say, turns: () => turns.map(({ text }) => text) };
    }

    it("is the caller's turn once the sound that brought it is over", async () => {
      const call = await heardIn("");
      pushPacket(call.bus, "vad.speech_started", "turn-1", { confidence: 0.9 });
      await call.say("Update", "seven");
      pushPacket(call.bus, "vad.speech_ended", "turn-1");
      await delay(800);
      expect(call.turns()).toEqual(["seven"]);

      await call.say("StartOfTurn", "Seven.");
      await call.say("EndOfTurn", "Seven.");
      expect(call.turns()).toEqual(["seven"]);

      await call.say("StartOfTurn", "seven");
      await call.say("EndOfTurn", "seven");
      expect(call.turns()).toEqual(["seven", "seven"]);
    });

    it("is not repeated when the caller goes on", async () => {
      const call = await heardIn("");
      pushPacket(call.bus, "vad.speech_started", "turn-1", { confidence: 0.9 });
      await call.say("Update", "two");
      pushPacket(call.bus, "vad.speech_ended", "turn-1");
      await delay(800);
      await call.say("StartOfTurn", "Two large");
      await call.say("EndOfTurn", "Two large boxes.");

      expect(call.turns()).toEqual(["two", "large boxes."]);
    });

    it("is not a turn when it was guessed from noise", async () => {
      const call = await heardIn("two");
      await delay(800);
      expect(call.turns()).toEqual([]);

      pushPacket(call.bus, "vad.speech_started", "turn-1", { confidence: 0.9 });
      pushPacket(call.bus, "vad.speech_ended", "turn-1");
      await delay(800);
      expect(call.turns()).toEqual([]);
    });

    it("is left to Flux when Flux opens the turn in time", async () => {
      const call = await heardIn("");
      pushPacket(call.bus, "vad.speech_started", "turn-1", { confidence: 0.9 });
      pushPacket(call.bus, "vad.speech_ended", "turn-1");
      await call.say("StartOfTurn", "seven");
      await delay(800);
      expect(call.turns()).toEqual([]);

      await call.say("EndOfTurn", "seven boxes");
      expect(call.turns()).toEqual(["seven boxes"]);
    });
  });

  it("maps TurnInfo events onto the bus: Update→stt.interim, EndOfTurn→stt.result+eos.turn_complete", async () => {
    const { bus, socket, stop } = await startFlux();
    const interims = collectPackets(bus, "stt.interim");
    const results = collectPackets(bus, "stt.result");
    const turnCompletes = collectPackets(bus, "eos.turn_complete");
    socket.send(turnInfo("StartOfTurn", { transcript: "what" }));
    socket.send(turnInfo("Update", { transcript: "what are" }));
    socket.send(
      turnInfo("EndOfTurn", {
        transcript: "what are the lab fees",
        words: [
          { word: "what", confidence: 0.99 },
          { word: "are", confidence: 0.97 },
        ],
        end_of_turn_confidence: 0.91,
      }),
    );
    await waitUntil(() => turnCompletes.length >= 1);
    await stop();

    expect(interims.map((p) => p.text)).toContain("what are");
    expect(results).toHaveLength(1);
    expect(results[0]!.text).toBe("what are the lab fees");
    expect(results[0]!.confidence).toBeCloseTo(0.98, 2);
    expect(turnCompletes).toEqual([
      expect.objectContaining({ contextId: "turn-1", text: "what are the lab fees" }),
    ]);
  });

  it("reports words only while somebody has the turn, because Flux also guesses words in noise", async () => {
    const { bus, socket, stop } = await startFlux();
    const interims = collectPackets(bus, "stt.interim");
    const turnCompletes = collectPackets(bus, "eos.turn_complete");
    socket.send(turnInfo("Update", { transcript: "two" }));
    socket.send(turnInfo("StartOfTurn", { transcript: "Hi." }));
    socket.send(turnInfo("Update", { transcript: "Hi. Can I" }));
    socket.send(turnInfo("EndOfTurn", { transcript: "Hi. Can I order?" }));
    socket.send(turnInfo("Update", { transcript: "nine" }));
    socket.send(turnInfo("StartOfTurn", { transcript: "Eggs" }));
    await waitUntil(() => interims.some(({ text }) => text === "Eggs"));
    await stop();

    expect(interims.map(({ text }) => text)).toEqual(["Hi.", "Hi. Can I", "Eggs"]);
    expect(turnCompletes.map(({ text }) => text)).toEqual(["Hi. Can I order?"]);
  });

  it("waits for a new turn after a reconnect", async () => {
    const { bus, server, socket, stop } = await startFlux();
    const interims = collectPackets(bus, "stt.interim");
    socket.send(turnInfo("StartOfTurn", { transcript: "Hi." }));
    await waitUntil(() => interims.length >= 1);
    socket.terminate();
    pushPacket(bus, "stt.audio", "turn-1", { audio: new Uint8Array(320) });
    await waitUntil(() => server.sockets.length >= 2);
    server.sockets[1]!.send(turnInfo("Update", { transcript: "two" }));
    server.sockets[1]!.send(turnInfo("StartOfTurn", { transcript: "Eggs" }));
    await waitUntil(() => interims.some(({ text }) => text === "Eggs"));
    await stop();

    expect(interims.map(({ text }) => text)).toEqual(["Hi.", "Eggs"]);
  });

  it("emits eos.interim on EagerEndOfTurn and eos.retracted on TurnResumed", async () => {
    const { bus, socket, stop } = await startFlux({ eager_eot_threshold: 0.4 });
    const eagers = collectPackets(bus, "eos.interim");
    const retractions = collectPackets(bus, "eos.retracted");
    socket.send(turnInfo("EagerEndOfTurn", { transcript: "book a room", end_of_turn_confidence: 0.55 }));
    await waitUntil(() => eagers.length >= 1);
    socket.send(turnInfo("TurnResumed"));
    await waitUntil(() => retractions.length >= 1);
    await stop();

    expect(eagers).toEqual([expect.objectContaining({ contextId: "turn-1", text: "book a room" })]);
    expect(retractions).toEqual([expect.objectContaining({ contextId: "turn-1" })]);
  });

  it("emits vad.speech_started on StartOfTurn (Flux owns barge-in signalling)", async () => {
    const { bus, socket, stop } = await startFlux();
    const speechStarts = collectPackets(bus, "vad.speech_started");
    socket.send(turnInfo("StartOfTurn", { transcript: "hello" }));
    await waitUntil(() => speechStarts.length >= 1);
    await stop();

    expect(speechStarts).toHaveLength(1);
  });

  it("emits usage.recorded with stage stt and audioSeconds on EndOfTurn", async () => {
    const { bus, socket, stop } = await startFlux();
    const usage = collectPackets(bus, "usage.recorded");
    socket.send(
      turnInfo("EndOfTurn", { transcript: "hello flux", words: [{ word: "hello", confidence: 0.9 }] }),
    );
    await waitUntil(() => usage.length >= 1);
    await stop();

    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-1",
        stage: "stt",
        provider: "deepgram",
        model: "flux-general-en",
        audioSeconds: 0.01,
      }),
    ]);
  });
});
