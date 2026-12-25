import { describe, expect, it } from "vitest";

import { recordFrom } from "@/test/test-helpers";

import { hasSessionDetails, sessionInfoRows } from "./session-info";

const NODE_READY = {
  type: "ready",
  sessionId: "node-session-1",
  turnId: "ctx-1",
  resumed: false,
  resumeWindowMs: 60_000,
  maxSessionDurationMs: 3_600_000,
  audio: {
    inputSampleRateHz: 16_000,
    outputSampleRateHz: 48_000,
    encoding: "opus",
    supportedInputCodecs: ["pcm_s16le", "opus"],
    channels: 1,
    targetFrameDurationMs: 20,
    binaryEnvelope: "syrinx.audio.v2",
    rawBinaryInput: false,
    maxInboundMessageBytes: 1_048_576,
  },
} as const;

const { targetFrameDurationMs: _nodeOnly, ...SHARED_AUDIO } = NODE_READY.audio;

const WORKERS_READY = {
  ...NODE_READY,
  sessionId: "cf-session-1",
  resumeWindowMs: 30_000,
  maxSessionDurationMs: 600_000,
  audio: {
    ...SHARED_AUDIO,
    outputSampleRateHz: 24_000,
    encoding: "pcm_s16le",
    supportedInputCodecs: ["pcm_s16le"],
    rawBinaryInput: true,
  },
} as const;

const configFrom = (ready: unknown, wsUrl: string) => recordFrom([ready], { wsUrl }).config;

const valueOf = (rows: readonly { key: string; value?: string }[], key: string) =>
  rows.find((row) => row.key === key)?.value;

describe("sessionInfoRows", () => {
  it.each([
    ["Node", NODE_READY, "ws://127.0.0.1:4173/ws", "node-session-1", "48000 Hz", "opus", "no", "60.00s"],
    ["Cloudflare", WORKERS_READY, "wss://worker.test/ws", "cf-session-1", "24000 Hz", "pcm_s16le", "yes", "30.00s"],
  ])(
    "matches the %s host's ready message field for field",
    (_host, ready, target, sessionId, outputSampleRateHz, encoding, rawBinaryInput, resumeWindowMs) => {
      const rows = sessionInfoRows(configFrom(ready, target));
      expect(Object.fromEntries(rows.map((row) => [row.key, row.value]))).toMatchObject({
        sessionId,
        target,
        inputSampleRateHz: "16000 Hz",
        outputSampleRateHz,
        encoding,
        binaryEnvelope: "syrinx.audio.v2",
        rawBinaryInput,
        resumeWindowMs,
      });
    },
  );

  it("shows which fields one runtime states and the other does not", () => {
    const node = sessionInfoRows(configFrom(NODE_READY, "ws://a/ws"));
    const workers = sessionInfoRows(configFrom(WORKERS_READY, "wss://b/ws"));
    const stated = (rows: readonly { key: string; value?: string }[]) =>
      rows.filter((row) => row.value !== undefined).map((row) => row.key);

    const onlyNode = stated(node).filter((key) => !stated(workers).includes(key));
    const onlyWorkers = stated(workers).filter((key) => !stated(node).includes(key));
    expect(onlyNode).toEqual(["targetFrameDurationMs"]);
    expect(onlyWorkers).toEqual([]);

    expect(workers.some((row) => row.key === "targetFrameDurationMs")).toBe(true);
    expect(valueOf(workers, "targetFrameDurationMs")).toBeUndefined();
    expect(valueOf(node, "targetFrameDurationMs")).toBe("20 ms");
  });

  it("keeps `false` distinct from not stated", () => {
    const stated = sessionInfoRows({ rawBinaryInput: false });
    const absent = sessionInfoRows({});
    expect(valueOf(stated, "rawBinaryInput")).toBe("no");
    expect(valueOf(absent, "rawBinaryInput")).toBeUndefined();
  });

  it("leaves a field the server never sent absent, rather than zero", () => {
    const rows = sessionInfoRows({ wsUrl: "ws://a/ws" });
    expect(rows.map((row) => row.value).filter((v) => v !== undefined)).toEqual(["ws://a/ws"]);
  });

  it("glosses the encoding without hiding its real name", () => {
    const rows = sessionInfoRows({ encoding: "pcm_s16le" });
    const row = rows.find((r) => r.key === "encoding");
    expect(row?.value).toBe("pcm_s16le");
    expect(row?.note).toMatch(/16-bit signed PCM/i);
  });
});

describe("hasSessionDetails", () => {
  it("is false before the server has said anything", () => {
    expect(hasSessionDetails({})).toBe(false);
    expect(hasSessionDetails({ wsUrl: "ws://a/ws" })).toBe(false);
  });

  it("is true once ready has landed", () => {
    expect(hasSessionDetails(configFrom(NODE_READY, "ws://a/ws"))).toBe(true);
    expect(hasSessionDetails(configFrom(WORKERS_READY, "wss://b/ws"))).toBe(true);
  });
});
