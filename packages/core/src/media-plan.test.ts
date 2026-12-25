import { describe, expect, it } from "vitest";

import { resolveMediaRoutePlan } from "./media-plan.js";
import type { AudioProcessor } from "./media-plane.js";
import type { AudioFormat, SpeechToTextAudioPacket, TextToSpeechAudioPacket, VoicePacket } from "./packets.js";
import { Route } from "./pipeline-bus.js";
import type { VoicePlugin } from "./plugin-contract.js";
import { VoiceAgentSession, type VoiceAgentSessionConfig } from "./voice-agent-session.js";

const MULAW: AudioFormat = { encoding: "mulaw", sampleRateHz: 8_000, channels: 1 };
const ALAW: AudioFormat = { encoding: "alaw", sampleRateHz: 8_000, channels: 1 };
const PCM16K: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 16_000, channels: 1 };
const PCM24K: AudioFormat = { encoding: "pcm_s16le", sampleRateHz: 24_000, channels: 1 };

describe("resolveMediaRoutePlan", () => {
  const base = {
    transportInput: MULAW,
    transportOutput: MULAW,
    sttCapabilities: { supportedInputFormats: [PCM16K, MULAW] },
    ttsCapabilities: { supportedOutputFormats: [PCM24K, MULAW] },
    hasLocalPcm16InboundConsumer: false,
    hasLocalPcm16OutboundConsumer: false,
  };

  it.each([
    ["both providers speak the carrier format", {}, true, true],
    ["a local consumer reads inbound PCM16", { hasLocalPcm16InboundConsumer: true }, false, true],
    ["a local consumer reads outbound PCM16", { hasLocalPcm16OutboundConsumer: true }, true, false],
    ["the recogniser only takes PCM16", { sttCapabilities: { supportedInputFormats: [PCM16K] } }, false, true],
    ["the voice only produces PCM16", { ttsCapabilities: { supportedOutputFormats: [PCM24K] } }, true, false],
    ["the providers declare nothing", { sttCapabilities: undefined, ttsCapabilities: undefined }, false, false],
    ["the law differs", { transportInput: ALAW, transportOutput: ALAW }, false, false],
    [
      "the sample rate differs",
      { transportInput: { ...MULAW, sampleRateHz: 16_000 }, transportOutput: { ...MULAW, sampleRateHz: 16_000 } },
      false,
      false,
    ],
  ])("when %s", (_label, change, inbound, outbound) => {
    const plan = resolveMediaRoutePlan({ ...base, ...change });
    expect([plan.inboundPassthrough, plan.outboundPassthrough]).toEqual([inbound, outbound]);
    expect(plan.inboundFormat.encoding).toBe(inbound ? "mulaw" : "pcm_s16le");
    expect(plan.outboundFormat.encoding).toBe(outbound ? "mulaw" : "pcm_s16le");
  });
});

describe("VoiceAgentSession.negotiateMediaRoute", () => {
  const speaks = (direction: "supportedInputFormats" | "supportedOutputFormats"): VoicePlugin => ({
    audioCapabilities: { [direction]: [MULAW] },
    async initialize() {},
    async close() {},
  });
  const reads = (kind: string): VoicePlugin => ({
    async initialize(bus) {
      bus.on(kind, () => undefined);
    },
    async close() {},
  });
  const processor = (requiredFormat?: AudioFormat): AudioProcessor => ({
    name: "tap",
    ...(requiredFormat ? { requiredFormat } : {}),
    process: (frame) => frame,
  });

  async function negotiated(
    config: Partial<VoiceAgentSessionConfig>,
    extra: { readonly plugin?: VoicePlugin; readonly listensTo?: string; readonly mixesOutbound?: boolean } = {},
  ): Promise<readonly [boolean, boolean]> {
    const session = new VoiceAgentSession({ plugins: {}, ...config });
    session.registerPlugin("stt", speaks("supportedInputFormats"));
    session.registerPlugin("tts", speaks("supportedOutputFormats"));
    if (extra.plugin) session.registerPlugin("extra", extra.plugin);
    await session.start();
    if (extra.listensTo) session.bus.on(extra.listensTo, () => undefined);
    const { mixesOutbound } = extra;
    const plan = session.negotiateMediaRoute({ input: MULAW, output: MULAW, ...(mixesOutbound ? { mixesOutbound } : {}) });
    await session.close();
    return [plan.inboundPassthrough, plan.outboundPassthrough];
  }

  it.each([
    ["nothing local reads PCM16", {}, {}, true, true],
    ["mediaPassthrough is false", { mediaPassthrough: false }, {}, false, false],
    ["the primary-speaker gate is asked for", { primarySpeakerBargeInEnabled: true }, {}, false, true],
    ["a voice detector listens", {}, { plugin: reads("vad.audio") }, false, true],
    ["a turn detector times agent audio", {}, { plugin: reads("tts.audio") }, true, false],
    ["an inbound processor requires PCM16", { inboundProcessors: [processor(PCM16K)] }, {}, false, true],
    ["an inbound processor declares no format", { inboundProcessors: [processor()] }, {}, false, true],
    ["an inbound processor accepts mu-law", { inboundProcessors: [processor(MULAW)] }, {}, true, true],
    ["an outbound processor requires PCM16", { outboundProcessors: [processor(PCM24K)] }, {}, true, false],
    ["outbound loudness is on", { outboundLoudness: { targetRms: 0.1 } }, {}, true, false],
    ["the transport mixes background audio", {}, { mixesOutbound: true }, true, false],
    ["caller audio is recorded", {}, { listensTo: "record.user_audio" }, false, true],
    ["agent audio is recorded", {}, { listensTo: "record.assistant_audio" }, true, false],
  ] as const)("when %s", async (_label, config, extra, inbound, outbound) => {
    expect(await negotiated(config, extra)).toEqual([inbound, outbound]);
  });

  it("refuses encoded caller audio that was never negotiated", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    await session.start();
    expect(() => session.media.pushInbound(new Uint8Array(160), 8_000, "turn", 0, "mulaw")).toThrow(
      /must be pcm_s16le, got mulaw/,
    );
    await session.close();
  });

  it("times mu-law playout at one byte per sample", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    session.registerPlugin("tts", speaks("supportedOutputFormats"));
    await session.start();
    session.negotiateMediaRoute({ input: MULAW, output: MULAW });
    const spoken: TextToSpeechAudioPacket[] = [];
    session.bus.on("tts.audio", (pkt) => {
      spoken.push(pkt as TextToSpeechAudioPacket);
    });
    const interrupted: VoicePacket[] = [];
    session.bus.on("interrupt.tts", (pkt) => {
      interrupted.push(pkt);
    });
    session.bus.push(Route.Media, {
      kind: "tts.audio",
      contextId: "turn",
      timestampMs: Date.now(),
      audio: new Uint8Array(1_600).fill(0xff),
      encoding: "mulaw",
      sampleRateHz: 8_000,
    } as TextToSpeechAudioPacket);
    session.bus.push(Route.Main, { kind: "tts.end", contextId: "turn", timestampMs: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 140));
    session.requestClientInterrupt("turn");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(spoken[0]).toMatchObject({ encoding: "mulaw", sampleRateHz: 8_000 });
    expect(interrupted).toHaveLength(1);
    await session.close();
  });

  it("feeds a mu-law recogniser when the transport delivers PCM16", async () => {
    const session = new VoiceAgentSession({ plugins: {} });
    session.registerPlugin("stt", speaks("supportedInputFormats"));
    const heard: SpeechToTextAudioPacket[] = [];
    session.bus.on("stt.audio", (pkt) => {
      heard.push(pkt as SpeechToTextAudioPacket);
    });
    await session.start();
    session.media.pushInbound(new Uint8Array(640), 16_000, "turn");
    expect(heard[0]).toMatchObject({ encoding: "mulaw" });
    expect(heard[0]!.audio).toEqual(new Uint8Array(160).fill(0xff));
    await session.close();
  });
});
