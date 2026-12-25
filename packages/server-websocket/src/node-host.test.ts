import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { SessionState, type VoiceAgentSession } from "@kuralle-syrinx/core";
import { encodePcm16ToMuLaw } from "@kuralle-syrinx/core/audio";
import {
  createSmartPbxMediaStreamServer,
  createTelnyxMediaStreamServer,
  createTwilioMediaStreamServer,
  createVoiceWebSocketServer,
  type VoiceWebSocketServer,
  type VoiceWebSocketServerOptions,
} from "./index.js";
import {
  observedSession,
  openSocket,
  readJsonMatching,
  setupTransportTestCleanup,
  startLoopbackTransportServer,
  waitForClose,
  waitForCondition,
} from "./test-helpers.js";
import { pushPacket } from "@kuralle-syrinx/core/testing";

setupTransportTestCleanup();

type Options = Pick<VoiceWebSocketServerOptions,
  "createSession" | "startupTimeoutMs" | "heartbeatIntervalMs" | "maxBufferedAmountBytes" | "maxInboundMessageBytes"
  | "outboundFrameDurationMs" | "resumeWindowMs" | "port" | "host">;

const payload = Buffer.from(encodePcm16ToMuLaw(new Int16Array(160))).toString("base64");
const media = { event: "media", media: { payload } };
const HOSTS: Array<[string, string, (options: Options) => Promise<VoiceWebSocketServer>, object[], string]> = [
  ["browser", "/ws", createVoiceWebSocketServer,
    [{ type: "audio", audio: "AAAAAA==", sampleRateHz: 16000, contextId: "browser-turn" }], "browser-turn"],
  ["twilio", "/twilio", createTwilioMediaStreamServer, [{
    event: "start",
    start: { streamSid: "MZ1", callSid: "CA1", mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
  }, media], "twilio-CA1"],
  ["telnyx", "/telnyx", createTelnyxMediaStreamServer, [{
    event: "start",
    stream_id: "s1",
    start: { call_control_id: "cc1", media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } },
  }, media], "telnyx-cc1"],
  ["smartpbx", "/media-stream", createSmartPbxMediaStreamServer, [{
    event: "start",
    start: { callId: "call1", accountId: "acct1", mediaFormat: { encoding: "g711_ulaw", sampleRate: 8000 } },
  }, media], "smartpbx-call1"],
];

function speak(session: VoiceAgentSession, contextId: string, samples: number): void {
  pushPacket(session.bus, "tts.audio", contextId, { audio: new Uint8Array(samples * 2), sampleRateHz: 16000 });
}

describe.each(HOSTS)("Node %s server", (name, path, create, opening, contextId) => {
  async function connect(options: Partial<Options> = {}) {
    const observed = observedSession();
    const { server, port } = await startLoopbackTransportServer(create, { createSession: () => observed.session, ...options });
    const client = await openSocket(`ws://127.0.0.1:${String(port)}${path}`, { perMessageDeflate: true });
    const answer = async (): Promise<void> => {
      for (const message of opening) client.send(JSON.stringify(message));
      await waitForCondition(() => observed.received.length === 1);
    };
    return { ...observed, server, client, answer };
  }

  it("carries audio both ways over a real socket, uncompressed, and closes the session after the peer leaves", async () => {
    const { client, session, received, answer } = await connect({ ...(name === "browser" ? { resumeWindowMs: 0 } : {}) });
    expect(client.extensions).toBe("");
    await answer();
    expect(received[0]!.contextId).toBe(contextId);
    const spoken = readJsonMatching(client, (message) => message.event === "media" || message.type === "tts_chunk");
    speak(session, contextId, 640);
    await spoken;
    client.close();
    await waitForCondition(() => session.state === SessionState.Closed);
  });

  it("pings idle peers", async () => {
    const { client } = await connect({ heartbeatIntervalMs: 5 });
    await new Promise<void>((resolve) => client.once("ping", () => resolve()));
  });

  it.each<[string, number, Partial<Options>, (host: Awaited<ReturnType<typeof connect>>) => void | Promise<void>]>([
    ["startup times out", 1011, { startupTimeoutMs: 5, createSession: () => new Promise(() => undefined) }, () => undefined],
    ["a message is too large", 1009, { maxInboundMessageBytes: 8 }, ({ client }) => client.send("x".repeat(9))],
    ["the peer reads too slowly", 1013, { maxBufferedAmountBytes: 4096 }, async ({ server, session, answer }) => {
      await answer();
      Object.defineProperty([...server.wsServer.clients][0]!, "bufferedAmount", { value: 4097 });
      speak(session, contextId, 640);
    }],
  ])("tells the peer why it closed when %s", async (_case, code, options, act) => {
    const host = await connect(options);
    const closed = waitForClose(host.client);
    await act(host);
    expect(await closed).toBe(code);
  });

  it("drains gracefully with 1001, but cuts a wedged peer off at the deadline", async () => {
    const idle = await connect();
    await idle.answer();
    const idleClosed = waitForClose(idle.client);
    await idle.server.close({ graceful: true, drainDeadlineMs: 5_000 });
    expect(await idleClosed).toBe(1001);

    const busy = await connect();
    await busy.answer();
    speak(busy.session, contextId, 16_000 * 30);
    await readJsonMatching(busy.client, (message) => message.event === "media" || message.type === "tts_chunk");
    const busyClosed = waitForClose(busy.client);
    await busy.server.close({ graceful: true, drainDeadlineMs: 60 });
    expect(await busyClosed).toBe(1006);
  });

  it("finishes queued audio before a graceful close", async () => {
    const { client, server, session, answer } = await connect();
    await answer();
    let frames = 0;
    client.on("message", (data, isBinary) => {
      if (!isBinary && /"(media|tts_chunk)"/.test(String(data))) frames += 1;
    });
    speak(session, contextId, 1600);
    await waitForCondition(() => frames > 0);
    await server.close({ graceful: true, drainDeadlineMs: 5_000 });
    expect(frames).toBeGreaterThanOrEqual(name === "browser" ? 4 : 5);
  });

  it("terminates peers at once on a plain close", async () => {
    const { client, server, answer } = await connect();
    await answer();
    const closed = waitForClose(client);
    await server.close();
    expect(await closed).toBe(1006);
    expect(client.readyState).toBe(WebSocket.CLOSED);
  });
});
