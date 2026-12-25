import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { PipelineBusImpl } from "@kuralle-syrinx/core";
import { collectPackets, pushPacket } from "@kuralle-syrinx/core/testing";

import { OPENAI_URL, UUID, createMockSocket, frameSizedPcm24k, pcmFromSamples, waitFor } from "./__tests__/test-helpers.js";
import { bytesToBase64, fromOpenAIRealtime } from "./from-openai-realtime.js";
import { RealtimeBridge } from "./realtime-bridge.js";

const srcDir = path.dirname(fileURLToPath(import.meta.url));

describe("edge safety (R-14)", () => {
  it("src/ contains no Buffer, process, or node:crypto imports", () => {
    const forbidden = [
      /\bfrom\s+["']node:crypto["']/,
      /\brequire\s*\(\s*["']node:crypto["']\s*\)/,
      /\bglobalThis\.Buffer\b/,
      /\bglobalThis\.process\b/,
      /\bprocess\.env\b/,
      /\bBuffer\.from\b/,
      /\bBuffer\.alloc\b/,
    ];
    const sources = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
    );
    expect(sources).toContain("realtime-bridge.ts");
    const hits = sources.flatMap((file) => {
      const text = readFileSync(path.join(srcDir, file), "utf8");
      return forbidden.filter((pattern) => pattern.test(text)).map((pattern) => `${file}: ${pattern.source}`);
    });
    expect(hits).toEqual([]);
  });

  it("fromOpenAIRealtime + RealtimeBridge round-trip audio via runtime-agnostic helpers", async () => {
    const mock = createMockSocket();
    const bridge = new RealtimeBridge(
      fromOpenAIRealtime({ apiKey: "edge-test-key", socketFactory: mock.factory, url: () => OPENAI_URL }),
    );
    const bus = new PipelineBusImpl();
    const turnChanges = collectPackets(bus, "turn.change");
    const ttsAudio = collectPackets(bus, "tts.audio");
    const started = bus.start();
    await bridge.initialize(bus, {});

    pushPacket(bus, "user.audio_received", "transport-turn", { audio: pcmFromSamples([100, 200, 300, 400]) });
    await waitFor(() => mock.sentTypes().includes("input_audio_buffer.append"));

    mock.inject(
      { type: "response.created" },
      { type: "response.output_audio.delta", delta: bytesToBase64(frameSizedPcm24k()) },
      { type: "response.done" },
    );
    await waitFor(() => ttsAudio.length > 0 && turnChanges.length > 0);

    const contextId = turnChanges[0]!.contextId;
    expect(contextId).toMatch(UUID);
    expect(ttsAudio[0]!.contextId).toBe(contextId);
    expect(ttsAudio[0]!.sampleRateHz).toBe(16_000);
    expect(ttsAudio[0]!.audio.byteLength).toBeGreaterThan(0);

    await bridge.close();
    bus.stop();
    await started;
  });
});
