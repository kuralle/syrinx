import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  NetworkImpairmentChannel,
  generateSyntheticSpeechPcm16,
  mulberry32,
  runMediaPlaneEvaluation,
  type MediaEvalReport,
  type NetworkImpairmentProfile,
} from "./media-eval-harness.js";
import type { Scheduler } from "./scheduler.js";

const CLEAN: NetworkImpairmentProfile = {
  lossRate: 0,
  burstLossProbability: 0,
  minJitterMs: 0,
  maxJitterMs: 0,
  seed: 1,
};
const MODERATE: NetworkImpairmentProfile = {
  lossRate: 0.03,
  burstLossProbability: 0.2,
  minJitterMs: 30,
  maxJitterMs: 50,
  seed: 2,
};
const HARSH: NetworkImpairmentProfile = {
  lossRate: 0.05,
  burstLossProbability: 0.3,
  minJitterMs: 40,
  maxJitterMs: 80,
  seed: 3,
};
const REPLY = "Once upon a time there was a small lighthouse.";

function expectSessionSurvived(report: MediaEvalReport): void {
  expect(report.monotonicSequenceValid).toBe(true);
  expect(report.turnCompletionHeldAndMerged).toBe(true);
  expect(report.transcripts).toEqual(["what is my balance", "i want to", "book a table", "tell me a story"]);
  expect(report.failoverRecoveredTurns).toBe(2);
  expect(report.providerErrors).toBe(0);
  expect(report.bargeInHeardPrefixPrecision).toBe("exact");
  expect(report.bargeInPlayedOutMs).toBe(1_000);
  expect(report.bargeInHeardText).toBe("Once upon a time");
  expect(REPLY.startsWith(report.bargeInHeardText)).toBe(true);
}

const rejections: unknown[] = [];
const recordRejection = (reason: unknown): void => {
  rejections.push(reason);
};
beforeAll(() => {
  process.on("unhandledRejection", recordRejection);
});
afterAll(() => {
  process.off("unhandledRejection", recordRejection);
});

describe("runMediaPlaneEvaluation", () => {
  it("loses nothing on a clean network", async () => {
    const report = await runMediaPlaneEvaluation(CLEAN);
    expectSessionSurvived(report);
    expect(report).toMatchObject({ framesDropped: 0, framesReordered: 0, maxJitterMs: 0, simulatedV2vMs: 740 });
  });

  it("holds up under 3% loss and 30-50 ms jitter", async () => {
    const report = await runMediaPlaneEvaluation(MODERATE);
    expectSessionSurvived(report);
    expect(report.framesDropped).toBeGreaterThan(0);
    expect(report.maxJitterMs).toBeGreaterThanOrEqual(30);
    expect(report.maxJitterMs).toBeLessThanOrEqual(50);
  });

  it("holds up under 5% loss and 40-80 ms jitter", async () => {
    const report = await runMediaPlaneEvaluation(HARSH);
    expectSessionSurvived(report);
    expect(report.framesDropped).toBeGreaterThan(0);
    expect(report.framesReordered).toBeGreaterThan(0);
    expect(report.maxJitterMs).toBeLessThanOrEqual(80);
  });

  it("produces byte-identical reports for the same seed and different ones for another", async () => {
    const [first, second, other] = await Promise.all([
      runMediaPlaneEvaluation(HARSH),
      runMediaPlaneEvaluation(HARSH),
      runMediaPlaneEvaluation({ ...HARSH, seed: 99 }),
    ]);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(first)).not.toBe(JSON.stringify(other));
  });

  it("keeps every invariant across seeds without an unhandled rejection", async () => {
    for (let seed = 100; seed < 125; seed += 1) {
      const report = await runMediaPlaneEvaluation({ ...HARSH, seed });
      expectSessionSurvived(report);
      expect(report.simulatedV2vMs).toBeGreaterThanOrEqual(740 + 2 * HARSH.minJitterMs - 40);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejections).toEqual([]);
  }, 30_000);
});

describe("NetworkImpairmentChannel", () => {
  const send = (profile: NetworkImpairmentProfile, packets: number) => {
    const pending: Array<{ readonly delayMs: number; readonly run: () => void }> = [];
    const scheduler: Scheduler = {
      schedule: (_key, delayMs, run) => void pending.push({ delayMs, run: () => void run() }),
      cancel: () => undefined,
    };
    const received: number[] = [];
    const channel = new NetworkImpairmentChannel<number>(scheduler, profile, (packet) => received.push(packet));
    for (let i = 0; i < packets; i += 1) channel.send(i);
    pending.sort((a, b) => a.delayMs - b.delayMs).forEach(({ run }) => run());
    return { received, stats: channel.stats };
  };

  it("accounts for every packet and keeps the long-run loss rate when losses come in bursts", () => {
    const { received, stats } = send({ ...HARSH, burstLossProbability: 0.6 }, 40_000);
    expect(stats.sent).toBe(40_000);
    expect(stats.delivered + stats.dropped).toBe(stats.sent);
    expect(received).toHaveLength(stats.delivered);
    expect(stats.dropped / stats.sent).toBeCloseTo(0.05, 1);
    expect(stats.dropped / stats.sent).toBeGreaterThan(0.04);
    expect(stats.dropped / stats.sent).toBeLessThan(0.06);
    expect(stats.reordered).toBeGreaterThan(0);
  });

  it("drops everything at 100% loss and nothing at 0%", () => {
    expect(send({ ...CLEAN, lossRate: 1 }, 50).stats).toMatchObject({ delivered: 0, dropped: 50 });
    expect(send(CLEAN, 50).received).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });

  it("rejects an impossible profile", () => {
    expect(() => send({ ...CLEAN, lossRate: 2 }, 1)).toThrow("lossRate");
    expect(() => send({ ...CLEAN, minJitterMs: 5 }, 1)).toThrow("jitter");
  });
});

describe("synthetic inputs", () => {
  it("repeats a seed's sequence within [0, 1)", () => {
    const [a, b] = [mulberry32(7), mulberry32(7)];
    const draws = Array.from({ length: 1_000 }, () => a());
    expect(draws).toEqual(Array.from({ length: 1_000 }, () => b()));
    expect(draws.every((value) => value >= 0 && value < 1)).toBe(true);
  });

  it("renders the requested duration and loudness as PCM16", () => {
    const speech = generateSyntheticSpeechPcm16(100, 16_000, 200, 0.5);
    expect(speech.byteLength).toBe(3_200);
    const peak = Math.max(...new Int16Array(speech.buffer, speech.byteOffset, 1_600).map(Math.abs));
    expect(peak).toBeGreaterThan(5_000);
    expect(peak).toBeLessThanOrEqual(Math.ceil(0.5 * 32_767));
    expect(generateSyntheticSpeechPcm16(100, 16_000, 200, 0.5)).toEqual(speech);
  });
});
