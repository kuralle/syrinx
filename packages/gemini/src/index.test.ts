import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PipelineBusImpl } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";
import { GeminiTTSPlugin } from "./index.js";

const generateContent = vi.fn();

vi.mock("@google/genai", () => ({
  GoogleGenAI: vi.fn().mockImplementation(() => ({
    models: { generateContent },
  })),
}));

afterEach(() => {
  generateContent.mockReset();
});

function response(pcm = [1, 2, 3, 4]) {
  const data = Buffer.from(pcm).toString("base64");
  return { candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/pcm", data } }] } }] };
}

async function startTts(config: Record<string, unknown> = {}) {
  const bus = new PipelineBusImpl();
  const started = bus.start();
  const plugin = new GeminiTTSPlugin();
  onTestFinished(async () => {
    await plugin.close();
    bus.stop();
    await started;
  });
  const packets = {
    audio: collectPackets(bus, "tts.audio"),
    ends: collectPackets(bus, "tts.end"),
    errors: collectPackets(bus, "tts.error"),
    usage: collectPackets(bus, "usage.recorded"),
  };
  await plugin.initialize(bus, { api_key: "test-gemini-key", ...config });
  return { ...packets, bus, plugin };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

describe("GeminiTTSPlugin", () => {
  it("emits tts.error for odd-length PCM16 without throwing into the bus pump", async () => {
    generateContent.mockResolvedValue(response([1, 2, 3]));
    const { bus, audio, errors } = await startTts();
    pushPacket(bus, "tts.done", "turn-odd-pcm", { text: "Hello." });
    await settle();

    expect(audio).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-odd-pcm",
        component: "tts",
        cause: expect.objectContaining({ message: expect.stringMatching(/even number of bytes/i) }),
      }),
    ]);
  });

  it.each([
    ["sends the raw text by default (no hardcoded persona lead-in)", {}, "Add Biology 101."],
    [
      "prepends a configured instruction lead-in",
      { instruction: "Read aloud warmly" },
      "Read aloud warmly: Add Biology 101.",
    ],
  ])("%s", async (_name, config, prompt) => {
    generateContent.mockResolvedValue(response());
    const { bus } = await startTts(config);
    pushPacket(bus, "tts.done", "t1", { text: "Add Biology 101." });
    await settle();

    expect(generateContent).toHaveBeenCalledTimes(1);
    const arg = generateContent.mock.calls[0]![0] as { contents: Array<{ parts: Array<{ text: string }> }> };
    expect(arg.contents[0]!.parts[0]!.text).toBe(prompt);
  });

  it("honors voice_name, language_code, sample_rate, and generation_config on generateContent", async () => {
    generateContent.mockResolvedValue(response());
    const { bus, audio } = await startTts({
      voice_name: "Puck",
      language_code: "en-IN",
      sample_rate: 24000,
      generation_config: { temperature: 0.4 },
    });
    pushPacket(bus, "tts.done", "turn-cfg", { text: "Hello." });
    await settle();

    expect(generateContent).toHaveBeenCalledTimes(1);
    const arg = generateContent.mock.calls[0]![0] as {
      config: {
        responseModalities: string[];
        speechConfig: {
          languageCode?: string;
          voiceConfig: { prebuiltVoiceConfig: { voiceName: string } };
        };
        temperature?: number;
      };
    };
    expect(arg.config.responseModalities).toEqual(["AUDIO"]);
    expect(arg.config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Puck");
    expect(arg.config.speechConfig.languageCode).toBe("en-IN");
    expect(arg.config.temperature).toBe(0.4);
    expect(audio[0]?.sampleRateHz).toBe(24000);
  });

  it("emits usage.recorded with stage tts and characters equal to synthesized text length", async () => {
    const text = "Hello there.";
    generateContent.mockResolvedValue(response());
    const { bus, ends, usage } = await startTts({ model: "gemini-2.5-flash-preview-tts" });
    pushPacket(bus, "tts.done", "turn-usage", { text });
    await settle();

    expect(ends).toEqual([expect.objectContaining({ contextId: "turn-usage" })]);
    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-usage",
        stage: "tts",
        provider: "gemini",
        model: "gemini-2.5-flash-preview-tts",
        characters: text.length,
      }),
    ]);
  });

  it("does not emit usage.recorded when synthesis is cancelled mid-flight", async () => {
    let finishSynthesis: (value: unknown) => void = () => {};
    generateContent.mockReturnValue(
      new Promise((resolve) => {
        finishSynthesis = resolve;
      }),
    );
    const { bus, plugin, usage } = await startTts();
    pushPacket(bus, "tts.done", "turn-cancel", { text: "This will be cancelled." });
    await vi.waitFor(() => expect(generateContent).toHaveBeenCalled(), { timeout: 500, interval: 10 });
    plugin.flush();
    finishSynthesis(response());
    await settle();

    expect(usage).toEqual([]);
  });

  it("does not emit usage.recorded when synthesis fails", async () => {
    generateContent.mockRejectedValue(new Error("upstream 500"));
    const { bus, errors, usage } = await startTts({ max_attempts: 1 });
    pushPacket(bus, "tts.done", "turn-fail", { text: "This will fail." });
    await settle();

    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(usage).toEqual([]);
  });
});
