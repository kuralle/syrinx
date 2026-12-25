import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VoiceAgentSession,
  type AudioEncoding,
  type SpeechToTextAudioPacket,
  type VoiceAgentSessionConfig,
  type VoicePlugin,
} from "@kuralle-syrinx/core";
import {
  StreamingPcm16Resampler,
  decodeMuLawToPcm16,
  pcm16SamplesToBytes,
} from "@kuralle-syrinx/core/audio";
import { runTelnyxEdgeWebSocketConnection } from "./edge-telnyx.js";
import { runTwilioEdgeWebSocketConnection } from "./edge-twilio.js";
import { InMemorySessionStore } from "./session-store.js";
import { createTelnyxMediaStreamServer } from "./telnyx.js";
import {
  FakeSocket,
  openSocket,
  setupTransportTestCleanup,
  startLoopbackTransportServer,
  telnyxStart,
  twilioStart,
  waitForCondition,
} from "./test-helpers.js";
import { createTwilioMediaStreamServer } from "./twilio.js";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

setupTransportTestCleanup();
afterEach(() => {
  vi.restoreAllMocks();
});

const CALLER_BYTES = Uint8Array.from({ length: 160 }, (_, index) => (index * 37) & 0xff);
const AGENT_BYTES = Uint8Array.from({ length: 480 }, (_, index) => (index * 91 + 7) & 0xff);
const BACKGROUND_AUDIO = { ambient: { pcm: new Int16Array(320), sampleRateHz: 16_000 } };

type WireMessage = { readonly event?: string; readonly media?: { readonly payload: string } };
type Law = Extract<AudioEncoding, "mulaw" | "alaw">;

interface Call {
  sendMedia(audio: Uint8Array): void;
  sentMedia(): Uint8Array[];
  hangUp(): Promise<void>;
}

interface CallOptions {
  readonly law?: Law;
  readonly backgroundAudio?: typeof BACKGROUND_AUDIO;
}

function provider(
  encoding: AudioEncoding,
  sampleRateHz: number,
  direction: "supportedInputFormats" | "supportedOutputFormats",
): VoicePlugin {
  return {
    audioCapabilities: { [direction]: [{ encoding, sampleRateHz, channels: 1 }] },
    async initialize() {},
    async close() {},
  };
}

function g711Session(
  law: Law,
  config: Partial<VoiceAgentSessionConfig> = {},
  vad?: VoicePlugin,
): { session: VoiceAgentSession; heard: SpeechToTextAudioPacket[] } {
  const session = new VoiceAgentSession({ plugins: {}, ...config });
  const heard = collectPackets(session.bus, "stt.audio");
  session.registerPlugin("stt", provider(law, 8_000, "supportedInputFormats"));
  session.registerPlugin("tts", provider(law, 8_000, "supportedOutputFormats"));
  if (vad) session.registerPlugin("vad", vad);
  return { session, heard };
}

function start(carrier: "twilio" | "telnyx", law: Law): string {
  return JSON.stringify(carrier === "twilio" ? twilioStart() : telnyxStart(law === "mulaw" ? "PCMU" : "PCMA"));
}

function mediaMessage(audio: Uint8Array): string {
  return JSON.stringify({ event: "media", media: { payload: Buffer.from(audio).toString("base64") } });
}

function payloads(messages: readonly WireMessage[]): Uint8Array[] {
  return messages
    .filter((message) => message.event === "media")
    .map((message) => new Uint8Array(Buffer.from(message.media!.payload, "base64")));
}

async function nodeCall(
  carrier: "twilio" | "telnyx",
  session: VoiceAgentSession,
  { law = "mulaw", backgroundAudio }: CallOptions = {},
): Promise<Call> {
  const shared = { createSession: () => session, ...(backgroundAudio ? { backgroundAudio } : {}) };
  const { server, port } =
    carrier === "twilio"
      ? await startLoopbackTransportServer(createTwilioMediaStreamServer, shared)
      : await startLoopbackTransportServer(createTelnyxMediaStreamServer, {
          ...shared,
          bidirectionalCodec: law === "mulaw" ? "PCMU" : "PCMA",
        });
  const client = await openSocket(`ws://127.0.0.1:${String(port)}/${carrier}`);
  const messages: WireMessage[] = [];
  client.on("message", (data) => messages.push(JSON.parse(String(data)) as WireMessage));
  client.send(start(carrier, law));
  return {
    sendMedia: (audio) => client.send(mediaMessage(audio)),
    sentMedia: () => payloads(messages),
    async hangUp() {
      client.close();
      await server.close();
    },
  };
}

async function edgeCall(
  carrier: "twilio" | "telnyx",
  session: VoiceAgentSession,
  { law = "mulaw", backgroundAudio }: CallOptions = {},
): Promise<Call> {
  const socket = new FakeSocket();
  const run = carrier === "twilio" ? runTwilioEdgeWebSocketConnection : runTelnyxEdgeWebSocketConnection;
  await run(socket, new Request(`https://edge.test/${carrier}?sessionId=call-1`), {
    sessionStore: new InMemorySessionStore(),
    createSession: () => session,
    keepAliveIntervalMs: 0,
    ...(backgroundAudio ? { backgroundAudio, backgroundIdleFrameMs: 60_000 } : {}),
  });
  socket.emit(start(carrier, law));
  return {
    sendMedia: (audio) => socket.emit(mediaMessage(audio)),
    sentMedia: () => payloads(socket.json()),
    async hangUp() {
      socket.emit({ event: "stop" });
      await session.close();
    },
  };
}

function speak(session: VoiceAgentSession, audio: Uint8Array, encoding: AudioEncoding, sampleRateHz: number): void {
  pushPacket(session.bus, "tts.audio", "reply", { audio, encoding, sampleRateHz });
}

function countResampling(): () => number {
  const spies = (["process", "fromMuLaw", "toMuLaw", "fromALaw", "toALaw"] as const).map((method) =>
    vi.spyOn(StreamingPcm16Resampler.prototype, method),
  );
  return () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
}

const CARRIERS = [
  ["Twilio on Node", "twilio", "mulaw", nodeCall],
  ["Twilio on the edge", "twilio", "mulaw", edgeCall],
  ["Telnyx PCMU on Node", "telnyx", "mulaw", nodeCall],
  ["Telnyx PCMU on the edge", "telnyx", "mulaw", edgeCall],
  ["Telnyx PCMA on Node", "telnyx", "alaw", nodeCall],
  ["Telnyx PCMA on the edge", "telnyx", "alaw", edgeCall],
] as const;

describe.each(CARRIERS)("%s", (_label, carrier, law, connect) => {
  it("hands carrier bytes to the recogniser and agent bytes to the carrier untouched", async () => {
    const resampled = countResampling();
    const { session, heard } = g711Session(law);
    const call = await connect(carrier, session, { law });

    call.sendMedia(CALLER_BYTES);
    await waitForCondition(() => heard.length === 1);
    speak(session, AGENT_BYTES, law, 8_000);
    await waitForCondition(() => call.sentMedia().length === 3);

    expect(heard[0]!.encoding).toBe(law);
    expect(Buffer.from(heard[0]!.audio)).toEqual(Buffer.from(CALLER_BYTES));
    expect(call.sentMedia().map((frame) => frame.byteLength)).toEqual([160, 160, 160]);
    expect(Buffer.concat(call.sentMedia())).toEqual(Buffer.from(AGENT_BYTES));
    expect(resampled()).toBe(0);
    await call.hangUp();
  });

  it("transcodes PCM16 speech on a call that negotiated passthrough", async () => {
    const { session, heard } = g711Session(law);
    const call = await connect(carrier, session, { law });
    call.sendMedia(CALLER_BYTES);
    await waitForCondition(() => heard.length === 1);
    speak(session, new Uint8Array(new Int16Array(960).buffer), "pcm_s16le", 24_000);
    await waitForCondition(() => Buffer.concat(call.sentMedia()).byteLength === 320);
    await call.hangUp();
  });

  it("transcodes both ways when a voice detector and a mixer need PCM16", async () => {
    const detected: Uint8Array[] = [];
    const vad: VoicePlugin = {
      async initialize(bus) {
        bus.on("vad.audio", (pkt) => {
          detected.push((pkt as unknown as { audio: Uint8Array }).audio);
        });
      },
      async close() {},
    };
    const { session, heard } = g711Session(law, {}, vad);
    const call = await connect(carrier, session, { law, backgroundAudio: BACKGROUND_AUDIO });

    call.sendMedia(CALLER_BYTES);
    await waitForCondition(() => heard.length === 1);
    expect(detected[0]!.byteLength).toBe(640);
    expect(heard[0]!.encoding).toBe(law);
    expect(heard[0]!.audio.byteLength).toBe(160);

    speak(session, new Uint8Array(480).fill(law === "mulaw" ? 0xff : 0xd5), law, 8_000);
    await waitForCondition(() => Buffer.concat(call.sentMedia()).byteLength === 480);
    await call.hangUp();
  });
});

describe("mediaPassthrough: false", () => {
  it("keeps the PCM16 path for a G.711 provider", async () => {
    const resampled = countResampling();
    const { session, heard } = g711Session("mulaw", { mediaPassthrough: false });
    const call = await edgeCall("twilio", session);
    call.sendMedia(CALLER_BYTES);
    await waitForCondition(() => heard.length === 1);
    expect(heard[0]!.encoding).toBe("mulaw");
    expect(resampled()).toBeGreaterThan(0);
    await call.hangUp();
  });
});

describe("a G.711 voice on a transport that did not negotiate passthrough", () => {
  it("reaches the transport as PCM16", async () => {
    const { session } = g711Session("mulaw");
    const audible = collectPackets(session.bus, "tts.audio");
    await session.start();
    speak(session, AGENT_BYTES, "mulaw", 8_000);
    expect(audible[0]).toMatchObject({ encoding: "pcm_s16le", sampleRateHz: 8_000 });
    expect(Buffer.from(audible[0]!.audio)).toEqual(Buffer.from(pcm16SamplesToBytes(decodeMuLawToPcm16(AGENT_BYTES))));
    await session.close();
  });
});
