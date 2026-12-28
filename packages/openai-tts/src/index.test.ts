import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PipelineBusImpl } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

import { OpenAICompatibleTTSPlugin } from "./index.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for openai-tts test condition");
}

function pcmSilence(sampleCount: number): Uint8Array {
  return new Uint8Array(sampleCount * 2);
}

function audioResponse(chunks: Uint8Array[]): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[i++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
}

function stubFetch(respond: () => Response) {
  const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respond());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function startTts(config: Record<string, unknown> = {}) {
  const bus = new PipelineBusImpl();
  const started = bus.start();
  const plugin = new OpenAICompatibleTTSPlugin();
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
  await plugin.initialize(bus, { base_url: "https://tts.test/v1", sample_rate: 16000, ...config });
  return { ...packets, bus, plugin };
}

async function synthesize(config: Record<string, unknown> = {}, chunks = [pcmSilence(8)], text = "hello") {
  const fetchMock = stubFetch(() => audioResponse(chunks));
  const packets = await startTts(config);
  pushPacket(packets.bus, "tts.text", "turn-1", { text });
  pushPacket(packets.bus, "tts.done", "turn-1", { text });
  await waitUntil(() => packets.ends.length >= 1 && packets.usage.length >= 1);
  const [url, init] = fetchMock.mock.calls[0]!;
  return {
    ...packets,
    fetchMock,
    url: String(url),
    init,
    headers: init?.headers as Record<string, string>,
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    audioBytes: packets.audio.reduce((total, packet) => total + packet.audio.byteLength, 0),
  };
}

describe("OpenAICompatibleTTSPlugin", () => {
  it("emits usage.recorded with stage tts and characters equal to synthesized text length", async () => {
    const text = "Hello usage.";
    const { usage } = await synthesize({ model: "gpt-4o-mini-tts" }, undefined, text);
    expect(usage).toEqual([
      expect.objectContaining({
        kind: "usage.recorded",
        contextId: "turn-1",
        stage: "tts",
        provider: "openai",
        model: "gpt-4o-mini-tts",
        characters: text.length,
      }),
    ]);
  });

  it("POSTs speech body with stream, pcm, and extra_body merged, and no voice when unconfigured", async () => {
    const { fetchMock, url, init, headers, body } = await synthesize(
      { extra_body: { task_type: "Base", num_steps: 8 } },
      undefined,
      "ආයුබෝවන්",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(url).toBe("https://tts.test/v1/audio/speech");
    expect(init?.method).toBe("POST");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(body).toEqual({
      model: "gpt-4o-mini-tts",
      input: "ආයුබෝවන්",
      response_format: "pcm",
      stream: true,
      task_type: "Base",
      num_steps: 8,
    });
  });

  it("honors response_format override and keeps stream true by default", async () => {
    const { body } = await synthesize({ response_format: "wav" });
    expect(body["response_format"]).toBe("wav");
    expect(body["stream"]).toBe(true);
  });

  it("sends the configured voice and api_key", async () => {
    const { body, headers } = await synthesize({ api_key: "sk-test", voice: "alloy" });
    expect(body["voice"]).toBe("alloy");
    expect(headers["Authorization"]).toBe("Bearer sk-test");
  });

  it("streams PCM into tts.audio at engine sampleRateHz then tts.end", async () => {
    const full = pcmSilence(48);
    const { audio, ends } = await synthesize({}, [full.subarray(0, 15), full.subarray(15)]);

    expect(audio.length).toBeGreaterThanOrEqual(1);
    for (const pkt of audio) {
      expect(pkt.kind).toBe("tts.audio");
      expect(pkt.contextId).toBe("turn-1");
      expect(pkt.sampleRateHz).toBe(16000);
      expect(pkt.audio.byteLength % 2).toBe(0);
      expect(pkt.audio.byteLength).toBeGreaterThan(0);
    }
    expect(ends).toEqual([expect.objectContaining({ kind: "tts.end", contextId: "turn-1" })]);
  });

  it("reports the end of a reply once, after its last sentence", async () => {
    stubFetch(() => audioResponse([pcmSilence(48)]));
    const { bus, audio, ends, usage } = await startTts();
    pushPacket(bus, "tts.text", "turn-1", { text: "One." });
    await waitUntil(() => usage.length === 1);
    expect(ends).toEqual([]);
    pushPacket(bus, "tts.text", "turn-1", { text: "Two." });
    pushPacket(bus, "tts.done", "turn-1", { text: "One. Two." });
    await waitUntil(() => ends.length === 1);
    expect(usage).toHaveLength(2);
    expect(audio.length).toBeGreaterThanOrEqual(2);
  });

  it("does not synthesize the waiting sentences of an interrupted reply", async () => {
    const spoken: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { input } = JSON.parse(String(init.body)) as { input: string };
      spoken.push(input);
      if (input !== "One.") return audioResponse([pcmSilence(48)]);
      return new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
    const { bus, ends, errors } = await startTts();
    pushPacket(bus, "tts.text", "turn-1", { text: "One." });
    pushPacket(bus, "tts.text", "turn-1", { text: "Two." });
    pushPacket(bus, "tts.done", "turn-1", { text: "One. Two." });
    await waitUntil(() => spoken.length === 1);
    pushPacket(bus, "interrupt.tts", "turn-1");
    pushPacket(bus, "tts.text", "turn-2", { text: "Three." });
    pushPacket(bus, "tts.done", "turn-2", { text: "Three." });
    await waitUntil(() => ends.length === 1);
    expect(spoken).toEqual(["One.", "Three."]);
    expect(ends[0]).toMatchObject({ contextId: "turn-2" });
    expect(errors).toEqual([]);
  });

  it.each([
    ["source_sample_rate_hz 24000 than 48000", 48, { source_sample_rate_hz: 48_000 }, { source_sample_rate_hz: 24_000 }],
    ["tempo 0.9 than 1.0", 2400, { tempo: 1.0 }, { tempo: 0.9 }],
  ])("produces more tts.audio bytes at %s for the same PCM stream", async (_name, samples, fewer, more) => {
    const { audioBytes: fewerBytes } = await synthesize(fewer, [pcmSilence(samples)]);
    const { audioBytes: moreBytes } = await synthesize(more, [pcmSilence(samples)]);
    expect(fewerBytes).toBeGreaterThan(0);
    expect(moreBytes).toBeGreaterThan(fewerBytes);
  });

  it("maps HTTP 503 to a recoverable tts.error", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch(() => new Response("Service Unavailable", { status: 503 }));
    const { bus, errors } = await startTts();
    pushPacket(bus, "tts.text", "turn-cold", { text: "cold" });
    await waitUntil(() => errors.length >= 1);

    expect(errors).toEqual([
      expect.objectContaining({
        kind: "tts.error",
        contextId: "turn-cold",
        component: "tts",
        isRecoverable: true,
      }),
    ]);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining("[openai-tts] cold start"));
  });

  it("prewarm issues GET {baseUrl}/models with auth when api_key is set", async () => {
    const fetchMock = stubFetch(() => new Response("{}", { status: 200 }));
    const { plugin } = await startTts({ api_key: "sk-test" });
    await plugin.prewarm();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://tts.test/v1/models");
    expect(init?.method).toBe("GET");
    expect((init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer sk-test");
  });

  it("swallows fetch rejection in prewarm", async () => {
    stubFetch(() => {
      throw new Error("network down");
    });
    const { plugin } = await startTts();
    await expect(plugin.prewarm()).resolves.toBeUndefined();
  });
});
