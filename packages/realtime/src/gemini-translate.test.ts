import { afterEach, describe, expect, it, vi } from "vitest";

import { createGeminiTranslateSession } from "./gemini-translate.js";

const sendRealtimeInput = vi.fn();
const closeSession = vi.fn();

const liveConnect = vi.fn().mockImplementation(async () => ({
  sendRealtimeInput,
  close: closeSession,
}));

vi.mock("@google/genai", () => ({
  GoogleGenAI: vi.fn().mockImplementation(() => ({
    live: { connect: liveConnect },
  })),
  Modality: { AUDIO: "AUDIO" },
}));

const frame = (byte: number): Uint8Array => new Uint8Array(640).fill(byte);

const openTranslate = () =>
  createGeminiTranslateSession({ apiKey: "test-key", targetLanguageCode: "es", onAudio: () => {} });

function sentAudio(call: number): Buffer {
  const arg = sendRealtimeInput.mock.calls[call]![0] as { audio: { data: string } };
  return Buffer.from(arg.audio.data, "base64");
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("createGeminiTranslateSession", () => {
  it("coalesces 20ms frames into 100ms chunks before sendRealtimeInput", async () => {
    const session = await openTranslate();
    for (let i = 0; i < 5; i += 1) session.sendAudio(frame(i));
    expect(sendRealtimeInput).toHaveBeenCalledTimes(1);
    expect(sentAudio(0)).toEqual(Buffer.concat([0, 1, 2, 3, 4].map(frame)));
  });

  it("flushes remainder on signalAudioStreamEnd and close", async () => {
    const session = await openTranslate();
    for (let i = 0; i < 3; i += 1) session.sendAudio(frame(9));
    expect(sendRealtimeInput).toHaveBeenCalledTimes(0);

    session.signalAudioStreamEnd();
    expect(sendRealtimeInput).toHaveBeenCalledTimes(2);
    expect(sentAudio(0).byteLength).toBe(1920);
    expect(sendRealtimeInput.mock.calls[1]![0]).toEqual({ audioStreamEnd: true });

    session.sendAudio(frame(7));
    await session.close();
    expect(sendRealtimeInput).toHaveBeenCalledTimes(3);
    expect(sentAudio(2).byteLength).toBe(640);
    expect(closeSession).toHaveBeenCalledTimes(1);
  });
});
