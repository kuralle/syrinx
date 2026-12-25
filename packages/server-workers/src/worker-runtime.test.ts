import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Miniflare, type MiniflareOptions } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { decodeSyrinxAudioEnvelope, encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { decodeMuLawToPcm16, encodePcm16ToMuLaw, resamplePcm16 } from "@kuralle-syrinx/core/audio";
import { createBrowserOpusCodec } from "@kuralle-syrinx/media-wasm/opus";

const execFileAsync = promisify(execFile);
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

type WorkersWebSocket = WebSocket & { accept(): void };

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TURN_DETECTION_FIXTURE = join(
  REPO_ROOT,
  "examples/02-hello-voice-headless/test/fixtures/gemini-turn-detection/02-reset-password.wav",
);
const WORKER_INPUT_RATE_HZ = 16000;

loadRepoEnv();
const liveEnv = {
  DEEPGRAM_API_KEY: process.env["DEEPGRAM_API_KEY"]?.trim() ?? "",
  OPENAI_API_KEY: process.env["OPENAI_API_KEY"]?.trim() ?? "",
  VECTORIZE: {},
};
const hasLiveKeys = Boolean(liveEnv.DEEPGRAM_API_KEY && liveEnv.OPENAI_API_KEY);
const liveTurnEnabled = hasLiveKeys && process.env["SYRINX_LIVE_WORKER_TEST"] === "1";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type WorkerModules = Array<{ type: "ESModule" | "CompiledWasm"; path: string; contents: string | Uint8Array }>;

interface WorkerBuild {
  readonly modulesRoot: string;
  readonly modules: WorkerModules;
}

async function makeTempDir(): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), "syrinx-worker-"));
  tempDirs.push(tmp);
  return tmp;
}

async function buildWorker(config = "wrangler.jsonc"): Promise<WorkerBuild> {
  const out = await makeTempDir();
  await execFileAsync(
    "npx",
    ["wrangler", "deploy", "--dry-run", "--outdir", out, "-c", config],
    { cwd: PKG_ROOT },
  );
  const files = await readdir(out);
  const script = files.find((name) => name.endsWith(".js"))!;
  const modules: WorkerModules = [
    { type: "ESModule", path: join(out, script), contents: await readFile(join(out, script), "utf8") },
  ];
  for (const name of files.filter((file) => file.endsWith(".wasm"))) {
    modules.push({ type: "CompiledWasm", path: join(out, name), contents: await readFile(join(out, name)) });
  }
  return { modulesRoot: out, modules };
}

function newMiniflare(build: WorkerBuild, bindings: Record<string, unknown>): Miniflare {
  return new Miniflare({
    modules: build.modules,
    modulesRoot: build.modulesRoot,
    compatibilityDate: "2026-06-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: {
      VOICE_CONVERSATIONS: { className: "VoiceConversation", useSQLite: true },
      TWILIO_VOICE_CONVERSATIONS: { className: "TwilioVoiceConversation", useSQLite: true },
      TELNYX_VOICE_CONVERSATIONS: { className: "TelnyxVoiceConversation", useSQLite: true },
    },
    vectorize: {
      VECTORIZE: { dimensions: 1536, metric: "cosine", index_name: "kuralle-university-kb" },
    },
    bindings,
  } as MiniflareOptions);
}

async function buildProbe(name: string, source: string): Promise<Miniflare> {
  const dir = await makeTempDir();
  const config = join(dir, "wrangler.jsonc");
  await writeFile(
    config,
    JSON.stringify({ name, main: "probe.ts", compatibility_date: "2026-06-01", compatibility_flags: ["nodejs_compat"] }),
  );
  await writeFile(join(dir, "probe.ts"), source);
  await symlink(join(PKG_ROOT, "node_modules"), join(dir, "node_modules"));
  const build = await buildWorker(config);
  return new Miniflare({
    modules: build.modules,
    modulesRoot: build.modulesRoot,
    compatibilityDate: "2026-06-01",
    compatibilityFlags: ["nodejs_compat"],
  } as MiniflareOptions);
}

describe("audio kernel in workerd", () => {
  it("resamples and compands exactly like the Node host", async () => {
    const input = Int16Array.from({ length: 480 }, (_, i) => Math.round(12_000 * Math.sin((2 * Math.PI * i) / 24)));
    const source = await makeTempDir();
    const config = join(source, "wrangler.jsonc");
    await writeFile(config, JSON.stringify({ name: "kernel-probe", main: "probe.ts", compatibility_date: "2026-06-01" }));
    await writeFile(
      join(source, "probe.ts"),
      `import { encodePcm16ToMuLaw, resamplePcm16 } from ${JSON.stringify(join(REPO_ROOT, "packages/core/src/audio/index.ts"))};
export default {
  fetch() {
    const input = Int16Array.from(${JSON.stringify(Array.from(input))});
    return Response.json({
      resampled: Array.from(resamplePcm16(input, 24000, 8000)),
      muLaw: Array.from(encodePcm16ToMuLaw(input)),
    });
  },
};
`,
    );
    const build = await buildWorker(config);
    expect(build.modules.map((module) => module.type)).toEqual(["ESModule", "CompiledWasm"]);
    const mf = new Miniflare({
      modules: build.modules,
      modulesRoot: build.modulesRoot,
      compatibilityDate: "2026-06-01",
    } as MiniflareOptions);
    try {
      const response = await mf.dispatchFetch("http://localhost/");
      expect(await response.json()).toEqual({
        resampled: Array.from(resamplePcm16(input, 24_000, 8_000)),
        muLaw: Array.from(encodePcm16ToMuLaw(input)),
      });
    } finally {
      await mf.dispose();
    }
  }, 30_000);
});

describe("opus in workerd", () => {
  const packages = (path: string): string => JSON.stringify(join(REPO_ROOT, "packages", path));

  function tone(frequencyHz: number, sampleRateHz: number, seconds: number): Int16Array {
    return Int16Array.from({ length: sampleRateHz * seconds }, (_, i) =>
      Math.round(12_000 * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRateHz)),
    );
  }

  it("encodes and decodes speech and music exactly like the Node host", async () => {
    const mf = await buildProbe(
      "opus-probe",
      `import { createEdgeOpusCodec } from ${packages("media-wasm/src/opus-workers.ts")};
export default {
  async fetch(request) {
    const input = Int16Array.from(await request.json());
    return Response.json(["speech", "music"].map((mode) => {
      const codec = createEdgeOpusCodec({ mode });
      const packets = codec.encodePcm16Frame(input);
      const decoded = packets.map((packet) => Array.from(codec.decodeOpusFrame(packet)));
      codec.close();
      return { packets: packets.map((packet) => Array.from(packet)), decoded };
    }));
  },
};
`,
    );
    try {
      const input = tone(440, 48_000, 0.2);
      const response = await mf.dispatchFetch("http://localhost/", {
        method: "POST",
        body: JSON.stringify(Array.from(input)),
      });
      const expected = (["speech", "music"] as const).map((mode) => {
        const codec = createBrowserOpusCodec({ mode });
        const packets = codec.encodePcm16Frame(input);
        const decoded = packets.map((packet) => Array.from(codec.decodeOpusFrame(packet)));
        codec.close();
        return { packets: packets.map((packet) => Array.from(packet)), decoded };
      });
      expect(expected[0]!.packets).toHaveLength(10);
      expect(await response.json()).toEqual(expected);
    } finally {
      await mf.dispose();
    }
  }, 30_000);

  it.each([
    ["speech", 440],
    ["music", 5_000],
  ] as const)("carries a %s call both ways over the edge WebSocket host", async (mode, hz) => {
    const mf = await buildProbe(
      "opus-edge-probe",
      `import { Route, VoiceAgentSession } from ${packages("core/src/index.ts")};
import { createVoiceEdgeWebSocketResponse } from ${packages("server-websocket/src/edge.ts")};
import { InMemorySessionStore } from ${packages("server-websocket/src/session-store.ts")};
const sessionStore = new InMemorySessionStore();
export default {
  fetch(request) {
    return createVoiceEdgeWebSocketResponse(request, {
      sessionStore,
      createSession: () => {
        const session = new VoiceAgentSession({ plugins: {} });
        session.registerPlugin("tts", {
          async initialize(bus) {
            bus.on("stt.audio", ({ contextId, audio }) => {
              bus.push(Route.Media, { kind: "tts.audio", contextId, timestampMs: Date.now(), audio, sampleRateHz: 16000 });
            });
          },
          async close() {},
        });
        return session;
      },
    });
  },
};
`,
    );
    try {
      const response = await mf.dispatchFetch("http://localhost/ws?sessionId=opus", {
        headers: { Upgrade: "websocket" },
      });
      const ws = (response as unknown as Response & { webSocket?: WorkersWebSocket }).webSocket!;
      const messages: Array<Record<string, unknown>> = [];
      const frames: Array<ReturnType<typeof decodeSyrinxAudioEnvelope>> = [];
      ws.addEventListener("message", ({ data }) => {
        if (typeof data === "string") messages.push(JSON.parse(data) as Record<string, unknown>);
        else frames.push(decodeSyrinxAudioEnvelope(new Uint8Array(data as ArrayBuffer)));
      });
      ws.accept();
      await waitFor(() => messages.some((message) => message["type"] === "ready"), 5_000);
      ws.send(JSON.stringify({ type: "codec_capability", downlinkEncoding: "opus", audioMode: mode }));

      const client = createBrowserOpusCodec({ mode });
      client.encodePcm16Frame(tone(hz, 48_000, 1)).forEach((packet, i) => {
        ws.send(encodeSyrinxAudioEnvelope(
          { sampleRateHz: 48_000, encoding: "opus", sequence: i + 1, durationMs: 20, audioMode: mode },
          packet,
        ));
      });
      await waitFor(() => frames.length >= 49, 5_000);

      expect(messages.filter((message) => message["type"] === "error")).toEqual([]);
      for (const { header } of frames) {
        expect(header).toMatchObject({ encoding: "opus", sampleRateHz: 48_000, audioMode: mode });
      }
      const heard = frames.flatMap(({ audio }) => Array.from(client.decodeOpusFrame(audio))).slice(9_600, 38_400);
      client.close();
      let re = 0;
      let im = 0;
      heard.forEach((sample, i) => {
        re += sample * Math.cos((2 * Math.PI * hz * i) / 48_000);
        im += sample * Math.sin((2 * Math.PI * hz * i) / 48_000);
      });
      expect((2 * Math.hypot(re, im)) / heard.length).toBeGreaterThan(8_000);
      ws.close();
    } finally {
      await mf.dispose();
    }
  }, 30_000);
});

describe("silero vad in workerd", () => {
  it("finds the caller's speech in a real recording", async () => {
    const mf = await buildProbe(
      "silero-probe",
      `import { PipelineBusImpl, Route } from "@kuralle-syrinx/core";
import { SileroVADPlugin } from "@kuralle-syrinx/silero-vad/workers";
export default {
  async fetch(request) {
    const pcm = new Uint8Array(await request.arrayBuffer());
    const bus = new PipelineBusImpl();
    const events = [];
    let atMs = 0;
    for (const kind of ["vad.speech_started", "vad.speech_ended", "vad.error"]) {
      bus.on(kind, (packet) => { events.push({ kind, contextId: packet.contextId, atMs }); });
    }
    const running = bus.start();
    const vad = new SileroVADPlugin();
    await vad.initialize(bus, {});
    for (let offset = 0; offset < pcm.byteLength; offset += 640) {
      atMs = offset / 32;
      bus.push(Route.Media, { kind: "vad.audio", contextId: "call", timestampMs: atMs, audio: pcm.subarray(offset, offset + 640) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await vad.close();
    bus.stop();
    await running;
    return Response.json(events);
  },
};
`,
    );
    try {
      const speech = readWav16kMono(TURN_DETECTION_FIXTURE);
      const silence = WORKER_INPUT_RATE_HZ;
      const pcm = new Int16Array(speech.length + 2 * silence);
      pcm.set(speech, silence);
      const response = await mf.dispatchFetch("http://localhost/", { method: "POST", body: new Uint8Array(pcm.buffer) });
      const events = (await response.json()) as Array<{ kind: string; contextId: string; atMs: number }>;
      expect(events.length).toBeGreaterThanOrEqual(2);
      expect(events.every((event) => event.contextId === "call")).toBe(true);
      expect(events.map((event) => event.kind)).toEqual(
        events.map((_, i) => (i % 2 === 0 ? "vad.speech_started" : "vad.speech_ended")),
      );
      const speechEndsAtMs = 1_000 + (speech.length / WORKER_INPUT_RATE_HZ) * 1_000;
      expect(events[0]!.atMs).toBeGreaterThanOrEqual(1_000);
      expect(events[0]!.atMs).toBeLessThan(speechEndsAtMs);
      expect(events.at(-1)!.kind).toBe("vad.speech_ended");
    } finally {
      await mf.dispose();
    }
  }, 30_000);
});

describe("VoiceConversation worker runtime", () => {
  it("boots in workerd and accepts a WebSocket upgrade", async () => {
    const build = await buildWorker();
    const mf = newMiniflare(build, {});
    try {
      const health = await mf.dispatchFetch("http://localhost/health");
      expect(health.status).toBe(200);
      expect(await health.text()).toBe("ok");

      const response = await mf.dispatchFetch("http://localhost/ws?sessionId=boot-smoke", {
        headers: { Upgrade: "websocket" },
      });
      expect(response.status).toBe(101);
      const ws = (response as unknown as Response & { webSocket?: WorkersWebSocket }).webSocket;
      expect(ws).toBeTruthy();
      ws!.accept();
      ws!.close();
    } finally {
      await mf.dispose();
    }
  }, 20_000);

  it.skipIf(!liveTurnEnabled)(
    "drives a real audio turn through Deepgram STT + kuralle + Deepgram TTS in workerd",
    async () => {
      expect(existsSync(TURN_DETECTION_FIXTURE)).toBe(true);
      const pcm16 = readWav16kMono(TURN_DETECTION_FIXTURE);
      const build = await buildWorker();
      const mf = newMiniflare(build, liveEnv);
      try {
        const response = await mf.dispatchFetch("http://localhost/ws?sessionId=live-turn", {
          headers: { Upgrade: "websocket" },
        });
        expect(response.status).toBe(101);
        const ws = (response as unknown as Response & { webSocket?: WorkersWebSocket }).webSocket;
        expect(ws).toBeTruthy();

        const messages: Array<string | ArrayBuffer> = [];
        ws!.addEventListener("message", (event) => {
          messages.push(event.data as string | ArrayBuffer);
        });
        ws!.accept();

        try {
          await waitFor(() => messages.some((m) => typeof m === "string" && m.includes('"type":"ready"')), 20_000);
        } catch {
          throw new Error(`session never became ready: ${firstSessionError(messages) ?? "no error reported"}`);
        }

        const frameSamples = (WORKER_INPUT_RATE_HZ / 1000) * 20;
        let sequence = 0;
        for (let offset = 0; offset < pcm16.length; offset += frameSamples) {
          const frame = pcm16.subarray(offset, Math.min(offset + frameSamples, pcm16.length));
          sequence += 1;
          ws!.send(JSON.stringify({
            type: "audio",
            audio: int16ToBase64(frame),
            sampleRateHz: WORKER_INPUT_RATE_HZ,
            sequence,
          }));
          await sleep(20);
        }

        await waitFor(
          () => messages.some((m) => typeof m === "string" && m.includes('"type":"stt_output"')),
          15_000,
        );
        await waitFor(
          () => messages.some((m) => typeof m === "string" && m.includes('"type":"tts_chunk"')),
          30_000,
        );

        const transcript = extractTranscript(messages);
        expect(transcript.length).toBeGreaterThan(0);
        expect(messages.some((m) => m instanceof ArrayBuffer && m.byteLength > 0)).toBe(true);

        console.log(`[live-turn] STT transcript: ${JSON.stringify(transcript)}`);
        ws!.close();
      } finally {
        await mf.dispose();
      }
    },
    90_000,
  );
});

describe("TwilioVoiceConversation worker runtime", () => {
  it("accepts a Twilio Media Streams WebSocket upgrade at /twilio", async () => {
    const build = await buildWorker();
    const mf = newMiniflare(build, {});
    try {
      const response = await mf.dispatchFetch("http://localhost/twilio?sessionId=twilio-boot", {
        headers: { Upgrade: "websocket" },
      });
      expect(response.status).toBe(101);
      const ws = (response as unknown as Response & { webSocket?: WorkersWebSocket }).webSocket;
      expect(ws).toBeTruthy();
      ws!.accept();
      ws!.close();
    } finally {
      await mf.dispose();
    }
  }, 20_000);

  it("returns <Connect><Stream> TwiML from /incoming-call pointing at /twilio", async () => {
    const build = await buildWorker();
    const mf = newMiniflare(build, {});
    try {
      const res = await mf.dispatchFetch("http://localhost/incoming-call", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "CallSid=CA0123456789abcdef&From=%2B15551234567",
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/xml");
      const twiml = await res.text();
      expect(twiml).toContain("<Connect>");
      expect(twiml).toContain("<Stream");
      expect(twiml).toContain("/twilio?sessionId=CA0123456789abcdef");
    } finally {
      await mf.dispose();
    }
  }, 20_000);

  it.skipIf(!liveTurnEnabled)(
    "answers an emulated Twilio Media Streams call end-to-end in workerd",
    async () => {
      expect(existsSync(TURN_DETECTION_FIXTURE)).toBe(true);
      const pcm16k = readWav16kMono(TURN_DETECTION_FIXTURE);
      const pcm8k = downsampleTo8k(pcm16k);
      const build = await buildWorker();
      const mf = newMiniflare(build, liveEnv);
      try {
        const response = await mf.dispatchFetch("http://localhost/twilio?sessionId=twilio-live", {
          headers: { Upgrade: "websocket" },
        });
        expect(response.status).toBe(101);
        const ws = (response as unknown as Response & { webSocket?: WorkersWebSocket }).webSocket;
        expect(ws).toBeTruthy();

        let downlinkFrames = 0;
        let downlinkPeak = 0;
        let clearReceived = false;
        ws!.addEventListener("message", (event) => {
          const data = event.data as string | ArrayBuffer;
          if (typeof data !== "string" || !data.startsWith("{")) return;
          const msg = JSON.parse(data) as Record<string, unknown>;
          if (msg.event === "media") {
            downlinkFrames += 1;
            const media = msg.media as { payload?: string } | undefined;
            if (media?.payload) {
              const pcm = decodeMuLawToPcm16(base64ToBytes(media.payload));
              for (const s of pcm) downlinkPeak = Math.max(downlinkPeak, Math.abs(s));
            }
          } else if (msg.event === "clear") {
            clearReceived = true;
          }
        });
        ws!.accept();

        const streamSid = "MZtwiliolivesmoke";
        ws!.send(JSON.stringify({ event: "connected", protocol: "Call", version: "1.0.0" }));
        ws!.send(JSON.stringify({
          event: "start",
          streamSid,
          start: { streamSid, callSid: "CAtwiliolivesmoke", mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
        }));

        const sendMulaw = (frame: Int16Array): void => {
          ws!.send(JSON.stringify({
            event: "media",
            streamSid,
            media: { payload: bytesToBase64(encodePcm16ToMuLaw(frame)) },
          }));
        };

        const frameSamples8k = 160;
        for (let offset = 0; offset < pcm8k.length; offset += frameSamples8k) {
          const frame = new Int16Array(frameSamples8k);
          frame.set(pcm8k.subarray(offset, Math.min(offset + frameSamples8k, pcm8k.length)));
          sendMulaw(frame);
          await sleep(20);
        }

        const deadline = Date.now() + 60_000;
        while (downlinkFrames === 0 && Date.now() < deadline) {
          sendMulaw(new Int16Array(frameSamples8k));
          await sleep(20);
        }

        ws!.send(JSON.stringify({ event: "stop", streamSid }));
        ws!.close();

        console.log(`[twilio-live] downlink media frames=${downlinkFrames} peak=${downlinkPeak} clear=${clearReceived}`);
        expect(downlinkFrames).toBeGreaterThan(0);
        expect(downlinkPeak).toBeGreaterThan(100);
      } finally {
        await mf.dispose();
      }
    },
    120_000,
  );
});

describe("TelnyxVoiceConversation worker runtime", () => {
  it("accepts a Telnyx Media Streaming WebSocket upgrade at /telnyx", async () => {
    const build = await buildWorker();
    const mf = newMiniflare(build, {});
    try {
      const response = await mf.dispatchFetch("http://localhost/telnyx?sessionId=telnyx-boot", {
        headers: { Upgrade: "websocket" },
      });
      expect(response.status).toBe(101);
      const ws = (response as unknown as Response & { webSocket?: WorkersWebSocket }).webSocket;
      expect(ws).toBeTruthy();
      ws!.accept();
      ws!.close();
    } finally {
      await mf.dispose();
    }
  }, 20_000);

  it("returns TeXML <Stream> from /telnyx-stream-start pointing at /telnyx", async () => {
    const build = await buildWorker();
    const mf = newMiniflare(build, {});
    try {
      const res = await mf.dispatchFetch(
        "http://localhost/telnyx-stream-start?sessionId=tx-session-1&codec=PCMA",
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/xml");
      const texml = await res.text();
      expect(texml).toContain("<Stream");
      expect(texml).toContain("/telnyx?sessionId=tx-session-1");
      expect(texml).toContain('bidirectionalCodec="PCMA"');
    } finally {
      await mf.dispose();
    }
  }, 20_000);

  it("returns streaming_start JSON from /telnyx-stream-start?format=streaming_start", async () => {
    const build = await buildWorker();
    const mf = newMiniflare(build, {});
    try {
      const res = await mf.dispatchFetch(
        "http://localhost/telnyx-stream-start?sessionId=tx-json-1&format=streaming_start&codec=G722",
      );
      expect(res.status).toBe(200);
      const body = await res.json() as {
        stream_url: string;
        stream_bidirectional_mode: string;
        stream_bidirectional_codec: string;
        stream_bidirectional_sampling_rate: number;
        send_silence_when_idle: boolean;
      };
      expect(body.stream_url).toContain("/telnyx?sessionId=tx-json-1");
      expect(body.stream_bidirectional_mode).toBe("rtp");
      expect(body.stream_bidirectional_codec).toBe("G722");
      expect(body.stream_bidirectional_sampling_rate).toBe(16000);
      expect(body.send_silence_when_idle).toBe(true);
    } finally {
      await mf.dispose();
    }
  }, 20_000);
});

function downsampleTo8k(samples: Int16Array): Int16Array {
  const out = new Int16Array(Math.floor(samples.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = samples[i * 2]!;
  return out;
}

function base64ToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function firstSessionError(messages: ReadonlyArray<string | ArrayBuffer>): string | null {
  for (const m of messages) {
    if (typeof m !== "string") continue;
    try {
      const parsed = JSON.parse(m) as { type?: string; message?: string };
      if (parsed.type === "error" && typeof parsed.message === "string") return parsed.message;
    } catch {
    }
  }
  return null;
}

function extractTranscript(messages: ReadonlyArray<string | ArrayBuffer>): string {
  for (const m of messages) {
    if (typeof m !== "string") continue;
    try {
      const parsed = JSON.parse(m) as { type?: string; transcript?: string };
      if (parsed.type === "stt_output" && typeof parsed.transcript === "string") return parsed.transcript;
    } catch {
    }
  }
  return "";
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error("timed out waiting for worker websocket output");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  return Buffer.from(bytes).toString("base64");
}

function readWav16kMono(path: string): Int16Array {
  const buf = readFileSync(path);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let sampleRate = 24000;
  let dataStart = -1;
  let dataLen = 0;
  let pos = 12;
  while (pos + 8 <= buf.byteLength) {
    const id = String.fromCharCode(buf[pos]!, buf[pos + 1]!, buf[pos + 2]!, buf[pos + 3]!);
    const size = view.getUint32(pos + 4, true);
    if (id === "fmt ") sampleRate = view.getUint32(pos + 8 + 4, true);
    if (id === "data") {
      dataStart = pos + 8;
      dataLen = size;
      break;
    }
    pos += 8 + size + (size % 2);
  }
  if (dataStart < 0) throw new Error(`no data chunk in WAV: ${path}`);
  const sampleCount = Math.floor(dataLen / 2);
  const src = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) src[i] = view.getInt16(dataStart + i * 2, true);
  return sampleRate === WORKER_INPUT_RATE_HZ ? src : resampleLinear(src, sampleRate, WORKER_INPUT_RATE_HZ);
}

function resampleLinear(src: Int16Array, fromHz: number, toHz: number): Int16Array {
  const outLen = Math.max(1, Math.round((src.length * toHz) / fromHz));
  const out = new Int16Array(outLen);
  const ratio = (src.length - 1) / Math.max(1, outLen - 1);
  for (let i = 0; i < outLen; i += 1) {
    const x = i * ratio;
    const i0 = Math.floor(x);
    const i1 = Math.min(src.length - 1, i0 + 1);
    const frac = x - i0;
    out[i] = Math.round(src[i0]! * (1 - frac) + src[i1]! * frac);
  }
  return out;
}

function loadRepoEnv(): void {
  const envPath = join(REPO_ROOT, ".env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!;
    if (process.env[key] !== undefined) continue;
    let value = match[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
