import { describe, it, expect, vi } from "vitest";
import { PipelineBusImpl, Route } from "./pipeline-bus.js";
import type { VoicePacket, ConversationMetricPacket } from "./packets.js";

function pkt(kind: string, contextId = "ctx-1"): VoicePacket {
  return { kind, contextId, timestampMs: Date.now() } as VoicePacket;
}

describe("media lane isolation", () => {
  it.each(["tts.audio", "user.audio_received"])(
    "dispatches %s before push returns while a Main handler is blocked",
    async (kind) => {
      const bus = new PipelineBusImpl();
      const drain = bus.start();
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let mainStarted = false;
      let mainFinished = false;
      bus.on(
        "tts.text",
        async () => {
          mainStarted = true;
          await blocked;
          mainFinished = true;
        },
        { serial: true },
      );
      const heard: string[] = [];
      bus.on(kind, (p: VoicePacket) => {
        heard.push(p.contextId);
      });

      bus.push(Route.Main, pkt("tts.text"));
      await vi.waitFor(() => expect(mainStarted).toBe(true));
      bus.push(Route.Media, pkt(kind, "a"), pkt(kind, "b"));

      expect(heard).toEqual(["a", "b"]);
      expect(mainFinished).toBe(false);
      release();
      bus.stop();
      await drain;
    },
  );

  it("holds media pushed before start and delivers it in order, synchronously, at start", async () => {
    const bus = new PipelineBusImpl();
    const heard: string[] = [];
    bus.on("stt.audio", (p) => {
      heard.push(p.contextId);
    });
    bus.on("stt.finalize", () => {
      heard.push("finalize");
    });
    bus.push(Route.Media, pkt("stt.audio", "a"), pkt("stt.audio", "b"));
    bus.push(Route.Main, pkt("stt.finalize"));
    expect(heard).toEqual([]);

    const drain = bus.start();

    expect(heard).toEqual(["a", "b", "finalize"]);
    bus.stop();
    await drain;
  });

  it("finishes delivering stt.audio to every subscriber before a finalize pushed during it", async () => {
    const bus = new PipelineBusImpl();
    const heard: string[] = [];
    bus.on("stt.audio", () => {
      heard.push("endpointer");
      bus.push(Route.Main, pkt("stt.finalize"));
    });
    bus.on("stt.audio", () => {
      heard.push("stt");
    });
    bus.on("stt.finalize", () => {
      heard.push("finalize");
    });
    const drain = bus.start();

    bus.push(Route.Media, pkt("stt.audio"));

    expect(heard).toEqual(["endpointer", "stt", "finalize"]);
    bus.stop();
    await drain;
  });

  it.each(["tts.audio", "stt.audio", "stt.finalize"])(
    "reports a serial async handler on %s once, because the media lane cannot wait for it",
    async (kind) => {
      const bus = new PipelineBusImpl();
      const errors: string[] = [];
      let heard = 0;
      bus.on(kind, async () => {}, { serial: true });
      bus.on(kind, () => {
        heard += 1;
      });
      bus.on("pipeline.error", (p) => {
        errors.push(p.cause.message);
      });
      const drain = bus.start();

      bus.push(Route.Media, pkt(kind), pkt(kind));

      expect(heard).toBe(2);
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(errors[0]).toContain(`"${kind}" is dispatched synchronously on the media lane`);
      bus.push(Route.Media, pkt(kind));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(errors).toHaveLength(1);
      bus.stop();
      await drain;
    },
  );

  it("still waits for a serial handler when its media kind travels on the critical lane", async () => {
    const bus = new PipelineBusImpl();
    const order: string[] = [];
    bus.on(
      "record.assistant_audio",
      async (p) => {
        order.push(`start ${p.contextId}`);
        await Promise.resolve();
        order.push(`end ${p.contextId}`);
      },
      { serial: true },
    );
    const drain = bus.start();

    bus.push(Route.Critical, pkt("record.assistant_audio", "a"), pkt("record.assistant_audio", "b"));

    await vi.waitFor(() => expect(order).toEqual(["start a", "end a", "start b", "end b"]));
    bus.stop();
    await drain;
  });

  it("reports a media handler that throws or rejects, and still runs the other handlers", async () => {
    const bus = new PipelineBusImpl();
    const errors: string[] = [];
    let heard = 0;
    bus.on("tts.audio", () => {
      throw new Error("threw");
    });
    bus.on(
      "tts.audio",
      async () => {
        throw new Error("rejected");
      },
      { concurrent: true },
    );
    bus.on("tts.audio", () => {
      heard += 1;
    });
    bus.on("pipeline.error", (p) => {
      errors.push(p.cause.message);
    });
    const drain = bus.start();

    bus.push(Route.Media, pkt("tts.audio"));

    expect(heard).toBe(1);
    await vi.waitFor(() => expect(errors).toEqual(["threw", "rejected"]));
    bus.stop();
    await drain;
  });

  it("warns once per media kind pushed on Route.Main in dev", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bus = new PipelineBusImpl();

    bus.push(Route.Main, pkt("tts.audio"));
    bus.push(Route.Main, pkt("tts.audio"));
    bus.push(Route.Main, pkt("user.audio_received"));

    expect(warnSpy).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it("drops the oldest media, and reports it, when more is pushed before start than the lane holds", async () => {
    const dropped: string[] = [];
    const metrics: string[] = [];
    const heard: string[] = [];
    const bus = new PipelineBusImpl({
      mediaCapacity: 2,
      onMediaDrop: (d) => {
        dropped.push(d.contextId);
      },
    });
    bus.on("tts.audio", (p) => {
      heard.push(p.contextId);
    });
    bus.on("metric.conversation", (p) => {
      metrics.push((p as ConversationMetricPacket).name);
    });

    bus.push(Route.Media, pkt("tts.audio", "1"), pkt("tts.audio", "2"), pkt("tts.audio", "3"));
    const drain = bus.start();

    expect(heard).toEqual(["2", "3"]);
    expect(dropped).toEqual(["1"]);
    await vi.waitFor(() => expect(metrics).toEqual(["pipeline.bus.media.dropped"]));
    bus.stop();
    await drain;
  });
});
