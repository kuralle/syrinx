import { afterEach, describe, expect, it } from "vitest";
import { asExchangeId, asTurnId, VoiceAgentSession } from "@kuralle-syrinx/core";
import {
  installTelephonyTurnRotation,
  wireTelephonyOutboundPipeline,
  type RotatableTurnContext,
} from "./outbound-playout-pipeline.js";
import { FakeSocket, sleep } from "./test-helpers.js";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

const TURN = "turn-drain";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function startSession() {
  const session = new VoiceAgentSession({ plugins: {} });
  const disposers: Array<() => void> = [];
  void session.start();
  cleanups.push(async () => {
    for (const dispose of disposers) dispose();
    await session.close();
  });
  return { session, disposers };
}

function wirePipeline(frameCounts: number[] = [], maxQueuedOutputAudioMs = 30_000) {
  const { session, disposers } = startSession();
  const socket = new FakeSocket();
  const stops: string[] = [];
  const handle = wireTelephonyOutboundPipeline({
    session,
    socket,
    disposers,
    outboundFrameDurationMs: 20,
    maxQueuedOutputAudioMs,
    callbacks: {
      carrierLabel: "test",
      getContextId: () => TURN,
      isActive: () => true,
      encodeFrames: () => Array.from({ length: frameCounts.shift() ?? 1 }, () => ({ contextId: TURN, send: () => true })),
      onInterrupt: () => undefined,
      onDrain: () => undefined,
      onStop: (reason) => stops.push(reason),
    },
  });
  const speak = (): void =>
    pushPacket(session.bus, "tts.audio", TURN, { audio: new Uint8Array(4), sampleRateHz: 8000 });
  return { session, socket, stops, handle, speak };
}

function rotateTurns(contextId: string) {
  const { session, disposers } = startSession();
  const state: RotatableTurnContext = { contextId, contextBase: contextId, turnCounter: 0 };
  const changes = collectPackets(session.bus, "turn.change");
  installTelephonyTurnRotation(session, disposers, state);
  return { session, state, changes };
}

describe("wireTelephonyOutboundPipeline", () => {
  it("drops the overflow tail at the cap without stopping playout or closing the socket", async () => {
    const { session, socket, stops, speak } = wirePipeline([10, 2], 200);
    const metrics = collectPackets(session.bus, "metric.conversation");
    speak();
    await sleep(5);
    speak();
    await sleep(20);

    const cleared = metrics.filter((metric) => metric.name === "test.overflow_playout_cleared_ms");
    expect(stops).toEqual([]);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.value).toMatch(/^\d+$/);
    expect(Number(cleared[0]!.value)).toBeGreaterThan(0);
    expect(socket.isOpen).toBe(true);
  });

  it("drainAndClose resolves immediately when the playout queue is idle", async () => {
    const { handle } = wirePipeline();
    const startedAt = Date.now();
    await handle.drainAndClose(Date.now() + 30_000);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it("drainAndClose settles promptly when the socket closes before queued playout finishes", async () => {
    const { socket, handle, speak } = wirePipeline([100]);
    speak();
    await sleep(50);
    expect(handle.isIdle()).toBe(false);

    const startedAt = Date.now();
    const drained = handle.drainAndClose(Date.now() + 30_000);
    await sleep(10);
    socket.close(1006, "");
    await drained;
    expect(Date.now() - startedAt).toBeLessThan(500);
  });
});

describe("installTelephonyTurnRotation", () => {
  it("rotates a per-turn contextId and emits turn.change on each completed turn", async () => {
    const { session, state, changes } = rotateTurns("twilio-CA123");
    expect(state.contextId).toBe("twilio-CA123");
    for (const [ended, next] of [["twilio-CA123", "twilio-CA123-t1"], ["twilio-CA123-t1", "twilio-CA123-t2"]] as const) {
      pushPacket(session.bus, "eos.turn_complete", ended, { text: "words", transcripts: [] });
      await sleep(0);
      expect(state.contextId).toBe(next);
    }
    expect(changes.map(({ contextId, previousContextId, reason }) => ({ contextId, previousContextId, reason }))).toEqual([
      { contextId: "twilio-CA123-t1", previousContextId: "twilio-CA123", reason: "telephony_turn_complete" },
      { contextId: "twilio-CA123-t2", previousContextId: "twilio-CA123-t1", reason: "telephony_turn_complete" },
    ]);
  });

  it("rotates once per turn a native front model commits", async () => {
    const { session, state } = rotateTurns("call");
    const commit = (contextId: string, exchangeId: string, text: string) =>
      pushPacket(session.bus, "user.turn_committed", contextId, {
        turnId: asTurnId(exchangeId),
        exchangeId: asExchangeId(exchangeId),
        text,
      });
    commit("r1", "x1", "");
    commit("r1", "x1", "late transcript");
    await sleep(5);
    expect(state.contextId).toBe("call-t1");
    commit("r2", "x2", "next");
    await sleep(5);
    expect(state.contextId).toBe("call-t2");
  });

  it("no-ops until a base is set", async () => {
    const { session, state } = rotateTurns("");
    pushPacket(session.bus, "eos.turn_complete", "", { text: "", transcripts: [] });
    await sleep(0);
    expect(state.contextId).toBe("");
    expect(state.turnCounter).toBe(0);
  });
});
