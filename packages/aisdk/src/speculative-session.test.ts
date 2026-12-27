import { afterEach, describe, expect, it } from "vitest";
import { VoiceAgentSession, type VoicePlugin } from "@kuralle-syrinx/core";
import { pushPacket } from "@kuralle-syrinx/core/testing";
import { finish, pause, textDelta } from "./__tests__/test-helpers.js";
import { fromStreamFactory } from "./from-ai-sdk.js";
import { ReasoningBridge } from "./index.js";

const turnDetector: VoicePlugin = {
  endpointingCapability: { owner: "smart_turn", supportsSpeculative: true },
  initialize: async () => undefined,
  close: async () => undefined,
};

let session: VoiceAgentSession | undefined;
afterEach(async () => {
  await session?.close();
});

async function openCall() {
  let replies = 0;
  const reasoner = fromStreamFactory(async function* () {
    replies += 1;
    yield textDelta(`Reply ${String(replies)}. `);
    yield finish("stop");
  });
  session = new VoiceAgentSession({ plugins: { eos: {}, bridge: {} }, endpointingOwner: "smart_turn" });
  session.registerPlugin("eos", turnDetector);
  session.registerPlugin("bridge", new ReasoningBridge(reasoner, { speculative: true }));
  const spoken: string[] = [];
  const errors: string[] = [];
  session.bus.on("tts.text", (packet) => void spoken.push((packet as { text: string }).text.trim()));
  session.on("error", (event) => void errors.push(event.message));
  await session.start();
  const { bus } = session;
  return {
    spoken,
    errors,
    maybeDone: async (text: string) => {
      pushPacket(bus, "eos.interim", "turn-1", { text });
      await pause(30);
    },
    segment: async (text: string) => {
      pushPacket(bus, "stt.result", "turn-1", { text, confidence: 1 });
      await pause(30);
    },
    turnEnds: async (text: string) => {
      pushPacket(bus, "eos.turn_complete", "turn-1", { text, transcripts: [] });
      await pause(60);
    },
  };
}

describe("a reply drafted early, in a call", () => {
  it("stays silent while the caller is still talking, even after part of their words is final", async () => {
    const call = await openCall();
    await call.maybeDone("Hi.");
    await call.segment("Hi.");
    await call.maybeDone("Hi. I have a question.");
    expect(call.spoken).toEqual([]);

    await call.segment("I have a question.");
    await call.turnEnds("Hi. I have a question.");
    expect(call.spoken).toEqual(["Reply 2."]);
    expect(call.errors).toEqual([]);
  });

  it("is replaced by one fresh reply when the caller said more than the draft heard", async () => {
    const call = await openCall();
    await call.maybeDone("My name is");
    await call.segment("My name is Joe.");
    await call.turnEnds("My name is Joe.");
    expect(call.spoken).toEqual(["Reply 2."]);
    expect(call.errors).toEqual([]);
  });
});
