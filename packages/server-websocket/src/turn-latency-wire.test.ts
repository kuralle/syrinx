import { expect, it } from "vitest";
import { VoiceAgentSession } from "@kuralle-syrinx/core";
import { createVoiceWebSocketServer } from "./index.js";
import type { TurnLatencyEvent } from "./turn-metrics.js";
import {
  openBrowserClientAndReadReady,
  readJsonMatching,
  setupTransportTestCleanup,
  startLoopbackTransportServer,
  waitForCondition,
} from "./test-helpers.js";
import { pushPacket } from "@kuralle-syrinx/core/testing";

setupTransportTestCleanup();

it("forwards turn_latency to the browser socket with present fields intact and absent ones omitted", async () => {
  const session = new VoiceAgentSession({ plugins: {} });
  const events: TurnLatencyEvent[] = [];
  session.on("turn_latency", (event) => void events.push(event));
  const { port } = await startLoopbackTransportServer(createVoiceWebSocketServer, { createSession: () => session });
  const [client] = await openBrowserClientAndReadReady(`ws://127.0.0.1:${String(port)}/ws`);
  const forwarded = readJsonMatching(client, (message) => message.type === "turn_latency");

  const t0 = Date.now();
  const turnId = "latency-turn";
  pushPacket(session.bus, "vad.speech_ended", turnId, {}, t0);
  pushPacket(session.bus, "eos.turn_complete", turnId, { text: "what are the lab fees", transcripts: [] }, t0 + 200);
  pushPacket(session.bus, "llm.delta", turnId, { text: "The fee is ten dollars." }, t0 + 900);
  pushPacket(session.bus, "tts.audio", turnId, { audio: new Uint8Array(320), sampleRateHz: 16000 }, t0 + 1150);
  pushPacket(session.bus, "tts.end", turnId, {}, t0 + 1200);
  await waitForCondition(() => events.length > 0, 2_000);

  const { tsMs: _tsMs, backchannelUsed: _backchannelUsed, ...measured } = events[0]!;
  const message = await forwarded;
  expect(message).toEqual({ type: "turn_latency", ...measured });
  expect(message.turnId).toBe(turnId);
  for (const field of ["queuedMs", "llmCallCount", "backchannelUsed", "tsMs"]) expect(message).not.toHaveProperty(field);
  await session.close();
});
