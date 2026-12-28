import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { expectCliError, useTempDir } from "./__fixtures__/test-helpers.js";
import { EXIT_CODES } from "./exit-codes.js";
import { assertTranscript, loadFixture, normalizeTranscript } from "./fixture.js";

describe("normalizeTranscript / assertTranscript", () => {
  it("ignores case, punctuation, and extra whitespace", () => {
    expect(normalizeTranscript("Hello,   World!")).toBe("hello world");
    expect(assertTranscript("Hello, World!", "hello   world").match).toBe(true);
  });

  it("flags a real drift", () => {
    expect(assertTranscript("book a flight to paris", "book a flight to london")).toMatchObject({
      match: false,
      expectedTranscript: "book a flight to paris",
      actualTranscript: "book a flight to london",
    });
  });
});

describe("loadFixture", () => {
  const temp = useTempDir();
  const SIDECAR = {
    format: "syrinx.fixture.v1",
    audioFile: "turn.wav",
    audio: { sampleRateHz: 16000, channels: 1, encoding: "pcm_s16le" },
  };

  it("loads a well-formed sidecar and prefers a sibling captured.wav", async () => {
    await writeFile(temp("turn.json"), JSON.stringify({ ...SIDECAR, expectedTranscript: "hi there" }));
    await writeFile(temp("captured.wav"), Buffer.from([1, 2, 3]));

    const loaded = loadFixture(temp("turn.json"));
    expect(loaded.sidecar.expectedTranscript).toBe("hi there");
    expect(loaded.wavPath).toBe(temp("captured.wav"));
  });

  it("falls back to audioFile when no sibling captured.wav exists", async () => {
    await writeFile(temp("turn.json"), JSON.stringify(SIDECAR));
    expect(loadFixture(temp("turn.json")).wavPath).toBe(temp("turn.wav"));
  });

  it.each([
    ["an unrecognised format", JSON.stringify({ ...SIDECAR, format: "other.v1" })],
    [
      "a capture config it cannot honestly replay (stereo / non-16kHz)",
      JSON.stringify({ ...SIDECAR, audio: { ...SIDECAR.audio, channels: 2 } }),
    ],
    ["malformed JSON", "{not json"],
    ["a missing file", undefined],
  ])("refuses %s", async (_name, contents) => {
    if (contents !== undefined) await writeFile(temp("turn.json"), contents);
    await expectCliError(() => loadFixture(temp("turn.json")), EXIT_CODES.USAGE);
  });

  it.each([
    ["Sinhala", "මගේ ඇණවුම කොහෙද", "ඔබගේ නම කුමක්ද"],
    ["Arabic", "أين طلبي", "ما اسمك"],
    ["Spanish", "¿Cuánto es?", "¿Cuento es?"],
  ])("tells two different %s sentences apart", (_language, expected, heard) => {
    expect(assertTranscript(expected, heard).match).toBe(false);
    expect(assertTranscript(expected, `${expected}.`).match).toBe(true);
  });
});
