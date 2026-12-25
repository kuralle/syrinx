import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeSyrinxAudioEnvelope, encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { describe, expect, it } from "vitest";

interface PageCodec {
  registerTurnEpoch(turnEpoch: number, turnId: string): void;
  encodeAudioEnvelope(
    metadata: { sampleRateHz: number; sequence: number; turnEpoch: number },
    audio: Uint8Array,
  ): Uint8Array;
  decodeAssistantAudio(data: ArrayBufferLike): { audio: ArrayBuffer; metadata: Record<string, unknown> | null };
}

const html = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");

function sourceBetween(start: string, end: string): string {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`index.html no longer contains ${start} ... ${end}`);
  return html.slice(from, to);
}

function loadPageCodec(): PageCodec {
  const source = [
    sourceBetween("const ENVELOPE_MAGIC", "let audioSequence"),
    sourceBetween("function registerTurnEpoch", "function announcedEpochFor"),
    sourceBetween("function encodeAudioEnvelope", "async function handleAudio"),
    sourceBetween("function decodeAssistantAudio", "async function ensureOutputContext"),
    "return { registerTurnEpoch, encodeAudioEnvelope, decodeAssistantAudio };",
  ].join("\n");
  return new Function(source)() as PageCodec;
}

describe("studio index.html downlink codec negotiation", () => {
  it("declares pcm_s16le downlink capability on connect", () => {
    expect(html).not.toMatch(/OpusDecoder|decodeOpus/);
    const open = html.slice(html.indexOf('addEventListener("open"'), html.indexOf('addEventListener("close"'));
    expect(open).toMatch(/"codec_capability"/);
    expect(open).toMatch(/downlinkEncoding:\s*"pcm_s16le"/);
  });

  it("exchanges syrinx.audio.v2 frames with core in both directions", () => {
    const page = loadPageCodec();
    page.registerTurnEpoch(3, "turn-a");
    const pcm = new Uint8Array([1, 0, 2, 0]);

    for (const sampleRateHz of [16_000, 22_050, 44_100]) {
      const uplink = decodeSyrinxAudioEnvelope(page.encodeAudioEnvelope({ sampleRateHz, sequence: 7, turnEpoch: 3 }, pcm));
      expect(uplink.header).toMatchObject({ sampleRateHz, sequence: 7, turnEpoch: 3, encoding: "pcm_s16le" });
      expect(uplink.audio).toEqual(pcm);

      const downlink = page.decodeAssistantAudio(
        encodeSyrinxAudioEnvelope({ sampleRateHz, sequence: 8, turnEpoch: 3 }, pcm).buffer,
      );
      expect(downlink.metadata).toEqual({ sampleRateHz, sequence: 8, contextId: "turn-a", encoding: "pcm_s16le" });
      expect(new Uint8Array(downlink.audio)).toEqual(pcm);
    }
  });

  it("rejects an Opus downlink and an unannounced turn with a clear error", () => {
    const page = loadPageCodec();
    const opus = encodeSyrinxAudioEnvelope({ sampleRateHz: 48_000, encoding: "opus" }, new Uint8Array(3));
    const unannounced = encodeSyrinxAudioEnvelope({ sampleRateHz: 16_000, turnEpoch: 9 }, new Uint8Array(2));

    expect(() => page.decodeAssistantAudio(opus.buffer)).toThrow(/decodes pcm_s16le only; server sent opus/);
    expect(() => page.decodeAssistantAudio(unannounced.buffer)).toThrow(/turnEpoch 9 was never announced/);
  });
});

describe("studio index.html capture turn lifecycle", () => {
  it("keeps the capture context open across VAD speech_ended until the server commits the turn", () => {
    const speechEnded = html.slice(
      html.indexOf('message.type === "speech_ended"'),
      html.indexOf('message.type === "audio_clear"'),
    );
    expect(speechEnded).toMatch(/drainPcmQueue\(turn\.id\)/);
    expect(speechEnded).not.toMatch(/activeTurn\s*=\s*null/);

    const turnComplete = html.slice(
      html.indexOf('message.type === "turn_complete"'),
      html.indexOf('message.type === "agent_tool_call"'),
    );
    expect(turnComplete).toMatch(/activeTurn\?\.id\s*===\s*turn\.id/);
    expect(turnComplete).toMatch(/activeTurn\s*=\s*null/);
  });
});

describe("studio index.html local speech-start barge-in", () => {
  it("flushes local assistant playout before sending a server client_interrupt", () => {
    const handler = html.slice(
      html.indexOf("function handleLocalSpeechStart"),
      html.indexOf("function createCaptureTurn"),
    );
    expect(handler).toMatch(/flushOutputAudio\(\)[\s\S]*sendClientInterrupt/);
    expect(handler).toMatch(/local_vad_speech_start/);
  });

  it("does not use browser speech_ended or silence as an EOS signal", () => {
    const capture = html.slice(
      html.indexOf("processorNode.onaudioprocess"),
      html.indexOf("sourceNode.connect"),
    );
    expect(capture).toMatch(/handleLocalSpeechStart/);
    expect(capture).not.toMatch(/eos\.turn_complete|turn_complete|client_eos|speech_ended/);
  });
});
