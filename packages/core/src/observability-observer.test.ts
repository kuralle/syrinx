import { describe, expect, it } from "vitest";
import { PipelineBusImpl } from "./pipeline-bus.js";
import { InMemoryMetricsExporter } from "./observability.js";
import { ObservabilityObserver } from "./observability-observer.js";
import type { TurnBoundaryEventPacket } from "./packets.js";
import { collectPackets, pushPacket } from "./testing.js";
import { settle } from "./test-helpers.js";

const SPEECH_ID = "turn-abc";
const DIMS = { provider: "p1", model: "m1", region: "r1" };

interface Observed {
  bus: PipelineBusImpl;
  exporter: InMemoryMetricsExporter;
  boundaries: TurnBoundaryEventPacket[];
}

async function withObserver(fn: (ctx: Observed) => Promise<void>): Promise<void> {
  const bus = new PipelineBusImpl();
  const exporter = new InMemoryMetricsExporter();
  const boundaries = collectPackets(bus, "obs.turn_boundary");
  const observer = new ObservabilityObserver({ bus, exporter, sessionId: "sess-1", dims: DIMS, getContextId: () => "" });
  observer.wire();

  const running = bus.start();
  await fn({ bus, exporter, boundaries });
  bus.stop();
  await running;
  observer.dispose();
}

function speak(bus: PipelineBusImpl, timestampMs: number): void {
  pushPacket(bus, "tts.audio", SPEECH_ID, { audio: new Uint8Array(320), sampleRateHz: 16000 }, timestampMs);
}

describe("ObservabilityObserver", () => {
  it("emits turn boundaries and v2v_ms histogram for a full turn", async () => {
    await withObserver(async ({ bus, exporter, boundaries }) => {
      pushPacket(bus, "vad.speech_started", SPEECH_ID, { confidence: 0.9 }, 1000);
      pushPacket(bus, "vad.speech_ended", SPEECH_ID, {}, 1100);
      pushPacket(bus, "eos.turn_complete", SPEECH_ID, { text: "hello", transcripts: [] }, 1200);
      await settle(20);
      speak(bus, 1300);
      speak(bus, 1400);
      pushPacket(bus, "tts.end", SPEECH_ID, {}, 1500);
      await settle(20);

      expect(boundaries.map((b) => b.boundary)).toEqual([
        "user_started_speaking",
        "user_stopped_speaking",
        "agent_thinking",
        "agent_started_speaking",
        "agent_audio_done",
      ]);
      for (const boundary of boundaries) {
        expect(boundary).toMatchObject({ kind: "obs.turn_boundary", sessionId: "sess-1", speechId: SPEECH_ID, ...DIMS });
        expect(boundary.monotonicMs).toBeGreaterThan(0);
        expect(boundary.cancelled).toBeUndefined();
      }

      for (const name of ["v2v_ms", "thinking_ms", "agent_speech_ms"]) {
        expect(exporter.histograms.find((h) => h.name === name)?.valueMs, name).toBeGreaterThanOrEqual(0);
      }
      expect(exporter.histograms.find((h) => h.name === "v2v_ms")?.tags).toEqual({
        ...DIMS,
        cancelled: "false",
        layer: "conversation",
      });
      for (const { tags } of exporter.histograms) {
        expect(tags).not.toHaveProperty("sessionId");
        expect(tags).not.toHaveProperty("speechId");
      }
    });
  });

  it("tags interruption boundary and histograms as cancelled", async () => {
    await withObserver(async ({ bus, exporter, boundaries }) => {
      pushPacket(bus, "interrupt.detected", SPEECH_ID, { source: "vad" }, 2000);
      await settle(20);

      expect(boundaries.find((b) => b.boundary === "interruption")?.cancelled).toBe(true);
      for (const { tags } of exporter.histograms.filter((h) => h.tags.cancelled === "true")) {
        expect(tags).toMatchObject({ sessionId: "sess-1", speechId: SPEECH_ID, cancelled: "true" });
      }
    });
  });

  it("uses provider/model/region dimensions from STT and TTS packets when present", async () => {
    const stt = { model: "nova-3", region: "global" };
    const tts = { model: "sonic-3", region: "global" };
    await withObserver(async ({ bus, exporter, boundaries }) => {
      pushPacket(bus, "vad.speech_ended", SPEECH_ID, {}, 1100);
      pushPacket(bus, "eos.turn_complete", SPEECH_ID, {
        text: "hello",
        transcripts: [
          {
            kind: "stt.result",
            contextId: SPEECH_ID,
            timestampMs: 1190,
            text: "hello",
            confidence: 0.9,
            provider: { name: "deepgram", ...stt },
          },
        ],
      }, 1200);
      await settle(20);
      pushPacket(bus, "tts.audio", SPEECH_ID, {
        audio: new Uint8Array(320),
        sampleRateHz: 16000,
        provider: { name: "cartesia", ...tts, cancelled: false },
      }, 1300);
      await settle(20);

      const boundary = (name: string) => boundaries.find((b) => b.boundary === name);
      expect(boundary("agent_thinking")).toMatchObject({ provider: "deepgram", ...stt });
      expect(boundary("agent_started_speaking")).toMatchObject({ provider: "cartesia", ...tts });
      expect(exporter.histograms.find((h) => h.name === "v2v_ms")?.tags).toMatchObject({ provider: "cartesia", ...tts });
    });
  });
});
