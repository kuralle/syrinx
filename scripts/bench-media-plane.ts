// SPDX-License-Identifier: MIT
//
// Media-plane benchmark: processor time per 20 ms audio frame, with no provider calls.
//
// Measures:
//   1. e2e_duplex_session: Full VoiceAgentSession + PipelineBus + PrimarySpeakerGate +
//      InteractionCoordinator + SyrinxAudioEnvelope encode/decode over 5,000 duplex frames
//      (100s of 20ms full-duplex audio: 16kHz inbound + 24kHz outbound).
//   2. telephony_duplex: the Node Twilio transport's media path over 5,000 frames, using the
//      same base64 calls as packages/server-websocket/src/twilio.ts
//      (base64 -> mulaw decode -> 8k->16k resample -> bytes; bytes -> 24k->8k resample ->
//       mulaw encode -> base64).
//   3. Component microbenches for attribution (resampler, mulaw, envelope, pcm, gate).
//
// Usage:
//   NODE_ENV=production tsx scripts/bench-media-plane.ts [--runs 5] [--frames 5000] [--profile] [--json]

import os from "node:os";
import { performance } from "node:perf_hooks";

import {
  VoiceAgentSession,
  Route,
  PrimarySpeakerGate,
  encodeSyrinxAudioEnvelope,
  decodeSyrinxAudioEnvelope,
  type PipelineBus,
  type VoicePlugin,
  type SpeechToTextAudioPacket,
  type TextToSpeechAudioPacket,
} from "../packages/core/src/index.js";
import {
  pcm16BytesToSamples,
  pcm16SamplesToBytes,
  decodeMuLawToPcm16,
  encodePcm16ToMuLaw,
  StreamingPcm16Resampler,
} from "../packages/core/src/audio/index.js";
import { decodeStrictBase64 } from "../packages/server-websocket/src/transport-helpers.js";

// =============================================================================
// CLI args
// =============================================================================

const args = process.argv.slice(2);
function getNumArg(name: string, fallback: number): number {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  const val = Number(args[idx + 1]);
  return Number.isFinite(val) && val > 0 ? Math.floor(val) : fallback;
}
const RUNS = getNumArg("--runs", 5);
const FRAMES = getNumArg("--frames", 5000);
const PROFILE_MODE = args.includes("--profile");
const JSON_MODE = args.includes("--json");

// =============================================================================
// Deterministic Audio Fixtures (20ms frames)
// =============================================================================

function makeSinePcm16(sampleRateHz: number, durationMs: number, freqHz: number, amp = 0.45): Uint8Array {
  const numSamples = Math.round((sampleRateHz * durationMs) / 1000);
  const bytes = new Uint8Array(numSamples * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRateHz) * 32767 * amp);
    view.setInt16(i * 2, sample, true);
  }
  return bytes;
}

function makeMuLawFixture(sampleRateHz: number, durationMs: number, freqHz: number): Uint8Array {
  const pcm = makeSinePcm16(sampleRateHz, durationMs, freqHz);
  return encodePcm16ToMuLaw(pcm16BytesToSamples(pcm));
}

// Timed runs hash every 16th byte so that hashing does not dominate the measurement.
// One extra untimed pass hashes every byte: that "Content" value is the one that proves
// two builds produce the same audio.
let hashEveryByte = false;

function fnv1aUpdate(hash: number, bytes: Uint8Array): number {
  let h = hash >>> 0;
  const step = !hashEveryByte && bytes.byteLength > 64 ? 16 : 1;
  for (let i = 0; i < bytes.byteLength; i += step) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

const INBOUND_16K_PCM = makeSinePcm16(16_000, 20, 310); // 640 bytes
const OUTBOUND_24K_PCM = makeSinePcm16(24_000, 20, 440); // 960 bytes
const INBOUND_8K_MULAW = makeMuLawFixture(8_000, 20, 310); // 160 bytes
const INBOUND_8K_MULAW_B64 = Buffer.from(INBOUND_8K_MULAW).toString("base64");

// Pre-encoded inbound v1 envelopes (simulating client -> edge binary frames)
const PRE_ENCODED_INBOUND_V1 = encodeSyrinxAudioEnvelope(
  { type: "audio", contextId: "turn-bench-1", sampleRateHz: 16_000, sequence: 1, encoding: "pcm_s16le", channels: 1 },
  INBOUND_16K_PCM,
);

// =============================================================================
// Probes
// =============================================================================

interface ProbeResult {
  name: string;
  durationMs: number;
  frames: number;
  checksum: number;
  errors: number;
}

async function runE2EDuplexSession(frames: number): Promise<ProbeResult> {
  let sttReceived = 0;
  let ttsReceived = 0;
  let errors = 0;
  let checksum = 0x811c9dc5;

  const mockStt: VoicePlugin = {
    name: "stt",
    async initialize(bus: PipelineBus) {
      bus.on<SpeechToTextAudioPacket>("stt.audio", (pkt) => {
        sttReceived += 1;
        checksum = fnv1aUpdate(checksum, pkt.audio);
      });
    },
    async close() {},
  };

  const mockEdgeOutbound: VoicePlugin = {
    name: "tts",
    async initialize(bus: PipelineBus) {
      bus.on<TextToSpeechAudioPacket>("tts.audio", (pkt) => {
        ttsReceived += 1;
        const wire = encodeSyrinxAudioEnvelope(
          {
            type: "audio",
            contextId: pkt.contextId,
            sampleRateHz: pkt.sampleRateHz,
            sequence: ttsReceived,
            encoding: "pcm_s16le",
            channels: 1,
          },
          pkt.audio,
        );
        checksum = fnv1aUpdate(checksum, wire);
      });
    },
    async close() {},
  };

  const session = new VoiceAgentSession({
    plugins: { stt: {}, tts: {} },
    endpointingOwner: "provider_stt",
    primarySpeakerBargeInEnabled: true,
    ttsStallMs: 0,
    vaqiMissedResponseMs: 0,
    inputCadenceTimeoutMs: 0,
  });
  session.registerPlugin("stt", mockStt);
  session.registerPlugin("tts", mockEdgeOutbound);
  session.on("error", () => {
    errors += 1;
  });

  await session.start();

  // Drain in batches of 50 frames (1 second of duplex audio) so queue stays realistic
  const batchSize = 50;
  const t0 = performance.now();
  let seq = 0;
  for (let start = 0; start < frames; start += batchSize) {
    const end = Math.min(frames, start + batchSize);
    for (let i = start; i < end; i += 1) {
      seq += 1;
      const decoded = decodeSyrinxAudioEnvelope(PRE_ENCODED_INBOUND_V1);
      session.bus.push(Route.Media, {
        kind: "user.audio_received",
        contextId: "turn-bench-1",
        timestampMs: 1000 + seq * 20,
        audio: decoded.audio,
        sampleRateHz: decoded.header.sampleRateHz,
      });
      session.bus.push(Route.Media, {
        kind: "tts.audio",
        contextId: "turn-bench-1",
        timestampMs: 1000 + seq * 20,
        audio: OUTBOUND_24K_PCM,
        sampleRateHz: 24_000,
      });
    }
    // Wait until batch finishes draining
    while (sttReceived < end || ttsReceived < end) {
      await new Promise((r) => setImmediate(r));
    }
  }
  const durationMs = performance.now() - t0;

  await session.close();

  if (sttReceived !== frames || ttsReceived !== frames) {
    errors += Math.abs(frames - sttReceived) + Math.abs(frames - ttsReceived);
  }
  return { name: "e2e_duplex_session", durationMs, frames, checksum: checksum >>> 0, errors };
}

async function runTelephonyDuplex(frames: number): Promise<ProbeResult> {
  const upResampler = new StreamingPcm16Resampler(8_000, 16_000);
  const downResampler = new StreamingPcm16Resampler(24_000, 8_000);
  let checksum = 0x811c9dc5;
  let errors = 0;

  const t0 = performance.now();
  for (let i = 0; i < frames; i += 1) {
    // Inbound Twilio: base64 -> mulaw -> PCM16 8k -> resample 16k -> bytes
    const mulawIn = decodeStrictBase64(INBOUND_8K_MULAW_B64, "media.payload");
    const pcm8k = decodeMuLawToPcm16(mulawIn);
    const pcm16k = upResampler.process(pcm8k);
    const bytes16k = pcm16SamplesToBytes(pcm16k);
    checksum = fnv1aUpdate(checksum, bytes16k);

    // Outbound Twilio: PCM16 24k bytes -> samples -> resample 8k -> mulaw -> base64
    const pcm24k = pcm16BytesToSamples(OUTBOUND_24K_PCM);
    const pcm8kOut = downResampler.process(pcm24k);
    const mulawOut = encodePcm16ToMuLaw(pcm8kOut);
    const b64Out = Buffer.from(mulawOut).toString("base64");
    checksum = fnv1aUpdate(checksum, mulawOut);
    checksum = (Math.imul(checksum ^ b64Out.length, 0x01000193) >>> 0);
  }
  const durationMs = performance.now() - t0;
  return { name: "telephony_duplex", durationMs, frames, checksum: checksum >>> 0, errors };
}

async function runResamplerMicro(frames: number): Promise<ProbeResult> {
  const resampler = new StreamingPcm16Resampler(24_000, 8_000);
  const samples = pcm16BytesToSamples(OUTBOUND_24K_PCM);
  let checksum = 0x811c9dc5;
  const t0 = performance.now();
  for (let i = 0; i < frames; i += 1) {
    const out = resampler.process(samples);
    checksum = (Math.imul(checksum ^ (out[0] ?? 0) ^ out.length, 0x01000193) >>> 0);
  }
  const durationMs = performance.now() - t0;
  return { name: "micro_resampler_24k_8k", durationMs, frames, checksum: checksum >>> 0, errors: 0 };
}

async function runMuLawMicro(frames: number): Promise<ProbeResult> {
  let checksum = 0x811c9dc5;
  const t0 = performance.now();
  for (let i = 0; i < frames; i += 1) {
    const pcm = decodeMuLawToPcm16(INBOUND_8K_MULAW);
    const enc = encodePcm16ToMuLaw(pcm);
    checksum = fnv1aUpdate(checksum, enc);
  }
  const durationMs = performance.now() - t0;
  return { name: "micro_mulaw_roundtrip", durationMs, frames, checksum: checksum >>> 0, errors: 0 };
}

async function runEnvelopeMicro(frames: number): Promise<ProbeResult> {
  let checksum = 0x811c9dc5;
  const t0 = performance.now();
  for (let i = 0; i < frames; i += 1) {
    const enc = encodeSyrinxAudioEnvelope(
      { type: "audio", contextId: "turn-bench-1", sampleRateHz: 24_000, sequence: i, encoding: "pcm_s16le", channels: 1 },
      OUTBOUND_24K_PCM,
    );
    const dec = decodeSyrinxAudioEnvelope(enc);
    checksum = fnv1aUpdate(checksum, dec.audio);
  }
  const durationMs = performance.now() - t0;
  return { name: "micro_envelope_v1", durationMs, frames, checksum: checksum >>> 0, errors: 0 };
}

async function runPcmMicro(frames: number): Promise<ProbeResult> {
  let checksum = 0x811c9dc5;
  const t0 = performance.now();
  for (let i = 0; i < frames; i += 1) {
    const samples = pcm16BytesToSamples(OUTBOUND_24K_PCM);
    const bytes = pcm16SamplesToBytes(samples);
    checksum = fnv1aUpdate(checksum, bytes);
  }
  const durationMs = performance.now() - t0;
  return { name: "micro_pcm_convert", durationMs, frames, checksum: checksum >>> 0, errors: 0 };
}

async function runSpeakerGateMicro(frames: number): Promise<ProbeResult> {
  const gate = new PrimarySpeakerGate({ enabled: true });
  let checksum = 0x811c9dc5;
  const t0 = performance.now();
  for (let i = 0; i < frames; i += 1) {
    gate.observeAssistantPlayout(OUTBOUND_24K_PCM);
    checksum = (Math.imul(checksum ^ i, 0x01000193) >>> 0);
  }
  const durationMs = performance.now() - t0;
  return { name: "micro_speaker_gate", durationMs, frames, checksum: checksum >>> 0, errors: 0 };
}

// =============================================================================
// Runner
// =============================================================================

const PROBES: Array<{ name: string; fn: (frames: number) => Promise<ProbeResult> }> = [
  { name: "e2e_duplex_session", fn: runE2EDuplexSession },
  { name: "telephony_duplex", fn: runTelephonyDuplex },
  { name: "micro_resampler_24k_8k", fn: runResamplerMicro },
  { name: "micro_mulaw_roundtrip", fn: runMuLawMicro },
  { name: "micro_envelope_v1", fn: runEnvelopeMicro },
  { name: "micro_pcm_convert", fn: runPcmMicro },
  { name: "micro_speaker_gate", fn: runSpeakerGateMicro },
];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

async function main(): Promise<void> {
  const envInfo = {
    node: process.version,
    nodeEnv: process.env.NODE_ENV ?? "(unset)",
    cpus: os.cpus().length,
    loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
    runs: PROFILE_MODE ? 1 : RUNS,
    frames: FRAMES,
  };

  if (PROFILE_MODE) {
    // Heavy single-pass profile mode for `node --cpu-prof`
    const profileFrames = Math.max(FRAMES, 10_000);
    await runE2EDuplexSession(profileFrames);
    await runTelephonyDuplex(profileFrames);
    if (!JSON_MODE) {
      console.log(`Profile pass complete (${profileFrames} frames each for e2e_duplex_session & telephony_duplex).`);
    }
    return;
  }

  // Warmup (discarded)
  for (const probe of PROBES) {
    await probe.fn(Math.min(200, FRAMES));
  }

  const samplesByProbe = new Map<string, ProbeResult[]>();
  for (const probe of PROBES) samplesByProbe.set(probe.name, []);

  for (let r = 0; r < RUNS; r += 1) {
    for (const probe of PROBES) {
      const res = await probe.fn(FRAMES);
      samplesByProbe.get(probe.name)!.push(res);
    }
  }

  const contentByProbe = new Map<string, number>();
  hashEveryByte = true;
  for (const probe of PROBES) {
    contentByProbe.set(probe.name, (await probe.fn(FRAMES)).checksum);
  }
  hashEveryByte = false;

  const summary = PROBES.map((probe) => {
    const list = samplesByProbe.get(probe.name)!;
    const durs = list.map((x) => x.durationMs);
    const medMs = median(durs);
    const minMs = Math.min(...durs);
    const maxMs = Math.max(...durs);
    const usPerFrame = (medMs * 1000) / FRAMES;
    const framesPerSec = Math.round((FRAMES / medMs) * 1000);
    const totalErrors = list.reduce((s, x) => s + x.errors, 0);
    const checksums = new Set(list.map((x) => x.checksum));
    return {
      name: probe.name,
      runs: RUNS,
      frames: FRAMES,
      medianMs: Number(medMs.toFixed(2)),
      minMs: Number(minMs.toFixed(2)),
      maxMs: Number(maxMs.toFixed(2)),
      usPerFrame: Number(usPerFrame.toFixed(2)),
      framesPerSec,
      errors: totalErrors,
      checksumHex: "0x" + list[0]!.checksum.toString(16).padStart(8, "0"),
      checksumStable: checksums.size === 1,
      contentHex: "0x" + contentByProbe.get(probe.name)!.toString(16).padStart(8, "0"),
    };
  });

  if (JSON_MODE) {
    console.log(JSON.stringify({ env: envInfo, results: summary }, null, 2));
    return;
  }

  console.log("=== Syrinx Media-Plane Benchmark ===");
  console.log(
    `Env: node=${envInfo.node} NODE_ENV=${envInfo.nodeEnv} cpus=${envInfo.cpus} load=${envInfo.loadAvg.join("/")} runs=${envInfo.runs} frames=${envInfo.frames}`,
  );
  console.log("");
  console.log(
    "Probe".padEnd(26) +
      "Median (ms)".padStart(12) +
      "Min-Max (ms)".padStart(18) +
      "us/frame".padStart(11) +
      "frames/s".padStart(12) +
      "Err".padStart(5) +
      "Checksum".padStart(13) +
      "Content".padStart(13),
  );
  console.log("-".repeat(110));
  for (const row of summary) {
    console.log(
      row.name.padEnd(26) +
        row.medianMs.toFixed(2).padStart(12) +
        `${row.minMs.toFixed(1)}-${row.maxMs.toFixed(1)}`.padStart(18) +
        row.usPerFrame.toFixed(2).padStart(11) +
        String(row.framesPerSec).padStart(12) +
        String(row.errors).padStart(5) +
        (row.checksumStable ? row.checksumHex : "UNSTABLE").padStart(13) +
        row.contentHex.padStart(13),
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
