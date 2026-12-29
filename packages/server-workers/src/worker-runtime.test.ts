import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Miniflare, type MiniflareOptions } from "miniflare";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { decodeSyrinxAudioEnvelope, encodeSyrinxAudioEnvelope } from "@kuralle-syrinx/core";
import { decodeMuLawToPcm16, encodePcm16ToMuLaw, resamplePcm16 } from "@kuralle-syrinx/core/audio";
import type { CallCounter } from "@kuralle-syrinx/cf-agents/call-counter";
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

const envPath = join(REPO_ROOT, ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);
const liveEnv = {
  DEEPGRAM_API_KEY: process.env["DEEPGRAM_API_KEY"]?.trim() ?? "",
  OPENAI_API_KEY: process.env["OPENAI_API_KEY"]?.trim() ?? "",
  VECTORIZE: {},
};
const hasLiveKeys = Boolean(liveEnv.DEEPGRAM_API_KEY && liveEnv.OPENAI_API_KEY);
const liveTurnEnabled = hasLiveKeys && process.env["SYRINX_LIVE_WORKER_TEST"] === "1";

const tempDirs: string[] = [];
const running: Miniflare[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((mf) => mf.dispose()));
});
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface WorkerBuild {
  readonly modulesRoot: string;
  readonly modules: Array<{ type: "ESModule" | "CompiledWasm"; path: string; contents: string | Uint8Array }>;
}

async function makeTempDir(): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), "syrinx-worker-"));
  tempDirs.push(tmp);
  return tmp;
}

async function buildWorker(config: string): Promise<WorkerBuild> {
  const out = await makeTempDir();
  await execFileAsync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", out, "-c", config], { cwd: PKG_ROOT });
  const files = await readdir(out);
  const script = files.find((name) => name.endsWith(".js"))!;
  const modules: WorkerBuild["modules"] = [
    { type: "ESModule", path: join(out, script), contents: await readFile(join(out, script), "utf8") },
  ];
  for (const name of files.filter((file) => file.endsWith(".wasm"))) {
    modules.push({ type: "CompiledWasm", path: join(out, name), contents: await readFile(join(out, name)) });
  }
  return { modulesRoot: out, modules };
}

function startMiniflare(build: WorkerBuild, compatibilityFlags: string[], options: Record<string, unknown> = {}): Miniflare {
  const mf = new Miniflare({
    ...build,
    compatibilityDate: "2026-06-01",
    compatibilityFlags,
    ...options,
  } as MiniflareOptions);
  running.push(mf);
  return mf;
}

let voiceWorkerBuild: Promise<WorkerBuild> | undefined;

async function startVoiceWorker(bindings: Record<string, unknown> = {}): Promise<Miniflare> {
  voiceWorkerBuild ??= buildWorker("wrangler.jsonc");
  return startMiniflare(await voiceWorkerBuild, ["nodejs_compat"], {
    durableObjects: {
      VOICE_CONVERSATIONS: { className: "VoiceConversation", useSQLite: true },
      TWILIO_VOICE_CONVERSATIONS: { className: "TwilioVoiceConversation", useSQLite: true },
      TELNYX_VOICE_CONVERSATIONS: { className: "TelnyxVoiceConversation", useSQLite: true },
      CALL_COUNTER: { className: "CallCounter", useSQLite: true },
    },
    vectorize: {
      VECTORIZE: { dimensions: 1536, metric: "cosine", index_name: "kuralle-university-kb" },
    },
    bindings,
  });
}

async function startProbe(name: string, source: string, flags = ["nodejs_compat"]) {
  const dir = await makeTempDir();
  const config = join(dir, "wrangler.jsonc");
  await writeFile(
    config,
    JSON.stringify({ name, main: "probe.ts", compatibility_date: "2026-06-01", compatibility_flags: flags }),
  );
  await writeFile(join(dir, "probe.ts"), source);
  await symlink(join(PKG_ROOT, "node_modules"), join(dir, "node_modules"));
  const build = await buildWorker(config);
  return { mf: startMiniflare(build, flags), moduleTypes: build.modules.map((module) => module.type) };
}

async function openSocket(mf: Miniflare, path: string): Promise<WorkersWebSocket> {
  const response = await mf.dispatchFetch(`http://localhost${path}`, { headers: { Upgrade: "websocket" } });
  expect(response.status).toBe(101);
  const ws = (response as unknown as Response & { webSocket?: WorkersWebSocket }).webSocket;
  expect(ws).toBeTruthy();
  return ws!;
}

const packageSource = (path: string): string => JSON.stringify(join(REPO_ROOT, "packages", path));

describe("audio kernel in workerd", () => {
  it("resamples and compands exactly like the Node host", async () => {
    const input = Int16Array.from({ length: 480 }, (_, i) => Math.round(12_000 * Math.sin((2 * Math.PI * i) / 24)));
    const { mf, moduleTypes } = await startProbe(
      "kernel-probe",
      `import { encodePcm16ToMuLaw, resamplePcm16 } from ${packageSource("core/src/audio/index.ts")};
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
      [],
    );
    expect(moduleTypes).toEqual(["ESModule", "CompiledWasm"]);
    const response = await mf.dispatchFetch("http://localhost/");
    expect(await response.json()).toEqual({
      resampled: Array.from(resamplePcm16(input, 24_000, 8_000)),
      muLaw: Array.from(encodePcm16ToMuLaw(input)),
    });
  }, 30_000);
});

describe("opus in workerd", () => {
  function tone(frequencyHz: number, sampleRateHz: number, seconds: number): Int16Array {
    return Int16Array.from({ length: sampleRateHz * seconds }, (_, i) =>
      Math.round(12_000 * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRateHz)),
    );
  }

  it("encodes and decodes speech and music exactly like the Node host", async () => {
    const { mf } = await startProbe(
      "opus-probe",
      `import { createEdgeOpusCodec } from ${packageSource("media-wasm/src/opus-workers.ts")};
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
  }, 30_000);

  it.each([
    ["speech", 440],
    ["music", 5_000],
  ] as const)("carries a %s call both ways over the edge WebSocket host", async (mode, hz) => {
    const { mf } = await startProbe(
      "opus-edge-probe",
      `import { Route, VoiceAgentSession } from ${packageSource("core/src/index.ts")};
import { createVoiceEdgeWebSocketResponse } from ${packageSource("server-websocket/src/edge.ts")};
import { InMemorySessionStore } from ${packageSource("server-websocket/src/session-store.ts")};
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
    const ws = await openSocket(mf, "/ws?sessionId=opus");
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
  }, 30_000);
});

describe("silero vad in workerd", () => {
  it("finds the caller's speech in a real recording", async () => {
    const { mf } = await startProbe(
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
  }, 30_000);
});

describe("turn detection in workerd", () => {
  it("ends the caller's turn after a real recording goes quiet", async () => {
    const { mf } = await startProbe(
      "turn-probe",
      `import { PipelineBusImpl, Route } from "@kuralle-syrinx/core";
import { SileroVADPlugin } from "@kuralle-syrinx/silero-vad/workers";
import { TurnDetectorPlugin } from "@kuralle-syrinx/turn-detector/workers";
export default {
  async fetch(request) {
    const pcm = new Uint8Array(await request.arrayBuffer());
    const bus = new PipelineBusImpl();
    const turns = [];
    let atMs = 0;
    bus.on("eos.turn_complete", ({ text }) => { turns.push({ text, atMs }); });
    bus.on("stt.finalize", ({ contextId }) => {
      bus.push(Route.Main, { kind: "stt.result", contextId, timestampMs: 0, text: "What can you do?", confidence: 1 });
    });
    const running = bus.start();
    const vad = new SileroVADPlugin();
    const eos = new TurnDetectorPlugin();
    await vad.initialize(bus, {});
    await eos.initialize(bus, { finalize_delay_ms: 0, incomplete_fallback_ms: 60000, max_delay_ms: 0 });
    for (let offset = 0; offset < pcm.byteLength; offset += 640) {
      atMs = offset / 32;
      bus.push(Route.Media, { kind: "vad.audio", contextId: "call", timestampMs: atMs, audio: pcm.subarray(offset, offset + 640) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await eos.close();
    await vad.close();
    bus.stop();
    await running;
    return Response.json(turns);
  },
};
`,
    );
    const speech = readWav16kMono(TURN_DETECTION_FIXTURE);
    const pcm = new Int16Array(speech.length + 2 * WORKER_INPUT_RATE_HZ);
    pcm.set(speech);
    const response = await mf.dispatchFetch("http://localhost/", { method: "POST", body: new Uint8Array(pcm.buffer) });
    const turns = (await response.json()) as Array<{ text: string; atMs: number }>;
    expect(turns).toEqual([{ text: "What can you do?", atMs: expect.any(Number) }]);
    expect(turns[0]!.atMs).toBeGreaterThan((speech.length / WORKER_INPUT_RATE_HZ) * 1_000 - 1_000);
  }, 30_000);
});

describe("voice worker runtime", () => {
  it.each([
    ["browser", "/ws?sessionId=boot-smoke"],
    ["Twilio Media Streams", "/twilio/twilio-boot"],
    ["Telnyx Media Streaming", "/telnyx?sessionId=telnyx-boot"],
  ])("boots in workerd and accepts a %s WebSocket upgrade", async (_transport, path) => {
    const mf = await startVoiceWorker();
    const health = await mf.dispatchFetch("http://localhost/health");
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");

    const ws = await openSocket(mf, path);
    ws.accept();
    ws.close();
  }, 20_000);

  it("sends Agents SDK control messages to browsers but never to a carrier", async () => {
    const mf = await startVoiceWorker();
    const controlMessages = async (path: string): Promise<string[]> => {
      const ws = await openSocket(mf, path);
      const types: string[] = [];
      ws.addEventListener("message", ({ data }) => {
        const type = typeof data === "string" ? String((JSON.parse(data) as { type?: string }).type) : "";
        if (type.startsWith("cf_agent_")) types.push(type);
      });
      ws.accept();
      await sleep(1_000);
      ws.close();
      return types;
    };

    const [browser, twilio, telnyx] = await Promise.all(
      ["/ws?sessionId=control", "/twilio/control", "/telnyx?sessionId=control"].map(controlMessages),
    );
    expect(browser).toContain("cf_agent_identity");
    expect(twilio).toEqual([]);
    expect(telnyx).toEqual([]);
  }, 20_000);

  it("takes only as many calls as the limit allows, and takes the next one when a call ends", async () => {
    const mf = await startVoiceWorker({
      MAX_CONCURRENT_CALLS: "1",
      DEEPGRAM_API_KEY: "unused",
      OPENAI_API_KEY: "unused",
    });
    const counter = (await mf.getDurableObjectNamespace("CALL_COUNTER")) as unknown as DurableObjectNamespace<CallCounter>;
    const active = () => counter.getByName("all").activeCalls();
    const call = async (path: string) => {
      const ws = await openSocket(mf, path);
      const messages: string[] = [];
      const closed = new Promise<number>((resolve) => ws.addEventListener("close", ({ code }) => resolve(code)));
      ws.addEventListener("message", ({ data }) => typeof data === "string" && messages.push(data));
      ws.accept();
      ws.send(new Uint8Array(320));
      return { messages, closed };
    };
    const answerPhone = async () => await (await mf.dispatchFetch("http://localhost/incoming-call?CallSid=CA1")).text();
    const lease = counter.getByName("all");
    await lease.take("another call", 1, 60_000);

    const refused = await call("/ws?sessionId=second");
    expect(await refused.closed).toBe(1013);
    expect(refused.messages.join()).toContain("All lines are busy");
    expect(await answerPhone()).toContain("All lines are busy");

    await lease.release("another call");
    expect(await answerPhone()).toContain("/twilio/CA1");
    expect(await active()).toBe(0);
    await lease.renew("a call whose Worker stopped", 1);
    await sleep(5);
    expect(await active()).toBe(0);
  }, 20_000);

  it("returns <Connect><Stream> TwiML from /incoming-call pointing at /twilio", async () => {
    const mf = await startVoiceWorker();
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
    expect(twiml).toContain("/twilio/CA0123456789abcdef\"");
  }, 20_000);

  it("returns TeXML <Stream> from /telnyx-stream-start pointing at /telnyx", async () => {
    const mf = await startVoiceWorker();
    const res = await mf.dispatchFetch("http://localhost/telnyx-stream-start?sessionId=tx-session-1&codec=PCMA");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/xml");
    const texml = await res.text();
    expect(texml).toContain("<Stream");
    expect(texml).toContain("/telnyx?sessionId=tx-session-1");
    expect(texml).toContain('bidirectionalCodec="PCMA"');
  }, 20_000);

  it("returns streaming_start JSON from /telnyx-stream-start?format=streaming_start", async () => {
    const mf = await startVoiceWorker();
    const res = await mf.dispatchFetch(
      "http://localhost/telnyx-stream-start?sessionId=tx-json-1&format=streaming_start&codec=G722",
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      stream_url: expect.stringContaining("/telnyx?sessionId=tx-json-1"),
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "G722",
      stream_bidirectional_sampling_rate: 16000,
      send_silence_when_idle: true,
    });
  }, 20_000);

  it.skipIf(!liveTurnEnabled)(
    "drives a real audio turn through Deepgram STT + kuralle + Deepgram TTS in workerd",
    async () => {
      const pcm16 = readWav16kMono(TURN_DETECTION_FIXTURE);
      const ws = await openSocket(await startVoiceWorker(liveEnv), "/ws?sessionId=live-turn");
      const messages: Array<Record<string, unknown>> = [];
      let binaryBytes = 0;
      ws.addEventListener("message", ({ data }) => {
        if (typeof data === "string") messages.push(JSON.parse(data) as Record<string, unknown>);
        else binaryBytes += (data as ArrayBuffer).byteLength;
      });
      ws.accept();
      const ofType = (type: string) => messages.find((message) => message["type"] === type);

      try {
        await waitFor(() => ofType("ready") !== undefined, 20_000);
      } catch {
        throw new Error(`session never became ready: ${String(ofType("error")?.["message"] ?? "no error reported")}`);
      }

      const frameSamples = (WORKER_INPUT_RATE_HZ / 1000) * 20;
      let sequence = 0;
      for (let offset = 0; offset < pcm16.length; offset += frameSamples) {
        const audio = toBase64(pcm16.slice(offset, offset + frameSamples));
        sequence += 1;
        ws.send(JSON.stringify({ type: "audio", audio, sampleRateHz: WORKER_INPUT_RATE_HZ, sequence }));
        await sleep(20);
      }

      await waitFor(() => ofType("stt_output") !== undefined, 15_000);
      await waitFor(() => ofType("tts_chunk") !== undefined, 30_000);

      const transcript = ofType("stt_output")!["transcript"] as string;
      expect(transcript.length).toBeGreaterThan(0);
      expect(binaryBytes).toBeGreaterThan(0);

      console.log(`[live-turn] STT transcript: ${JSON.stringify(transcript)}`);
      ws.close();
    },
    90_000,
  );

  it.skipIf(!liveTurnEnabled)(
    "answers an emulated Twilio Media Streams call end-to-end in workerd",
    async () => {
      const pcm8k = readWav16kMono(TURN_DETECTION_FIXTURE).filter((_, i) => i % 2 === 0);
      const ws = await openSocket(await startVoiceWorker(liveEnv), "/twilio/twilio-live");

      let downlinkFrames = 0;
      let downlinkPeak = 0;
      let clearReceived = false;
      ws.addEventListener("message", ({ data }) => {
        if (typeof data !== "string" || !data.startsWith("{")) return;
        const msg = JSON.parse(data) as { event?: string; media?: { payload?: string } };
        if (msg.event === "clear") clearReceived = true;
        if (msg.event !== "media") return;
        downlinkFrames += 1;
        const pcm = decodeMuLawToPcm16(new Uint8Array(Buffer.from(msg.media?.payload ?? "", "base64")));
        for (const sample of pcm) downlinkPeak = Math.max(downlinkPeak, Math.abs(sample));
      });
      ws.accept();

      const streamSid = "MZtwiliolivesmoke";
      const mediaFormat = { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 };
      ws.send(JSON.stringify({ event: "connected", protocol: "Call", version: "1.0.0" }));
      ws.send(
        JSON.stringify({
          event: "start",
          streamSid,
          start: { streamSid, callSid: "CAtwiliolivesmoke", mediaFormat },
        }),
      );

      const frameSamples8k = 160;
      const sendFrame = async (samples: Int16Array): Promise<void> => {
        const frame = new Int16Array(frameSamples8k);
        frame.set(samples);
        const payload = toBase64(encodePcm16ToMuLaw(frame));
        ws.send(JSON.stringify({ event: "media", streamSid, media: { payload } }));
        await sleep(20);
      };
      for (let offset = 0; offset < pcm8k.length; offset += frameSamples8k) {
        await sendFrame(pcm8k.subarray(offset, offset + frameSamples8k));
      }
      const deadline = Date.now() + 60_000;
      while (downlinkFrames === 0 && Date.now() < deadline) await sendFrame(new Int16Array(0));

      ws.send(JSON.stringify({ event: "stop", streamSid }));
      ws.close();

      console.log(`[twilio-live] downlink media frames=${downlinkFrames} peak=${downlinkPeak} clear=${clearReceived}`);
      expect(downlinkFrames).toBeGreaterThan(0);
      expect(downlinkPeak).toBeGreaterThan(100);
    },
    120_000,
  );
});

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

function toBase64({ buffer, byteOffset, byteLength }: Int16Array | Uint8Array): string {
  return Buffer.from(buffer, byteOffset, byteLength).toString("base64");
}

function readWav16kMono(path: string): Int16Array {
  const wav = readFileSync(path);
  const sampleRate = wav.readUInt32LE(wav.indexOf("fmt ") + 12);
  const data = wav.indexOf("data");
  if (data < 0) throw new Error(`no data chunk in WAV: ${path}`);
  const samples = Int16Array.from({ length: wav.readUInt32LE(data + 4) >> 1 }, (_, i) =>
    wav.readInt16LE(data + 8 + i * 2),
  );
  return sampleRate === WORKER_INPUT_RATE_HZ ? samples : resamplePcm16(samples, sampleRate, WORKER_INPUT_RATE_HZ);
}
