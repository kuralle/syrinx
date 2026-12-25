import { writeFile } from "node:fs/promises";
import { describe, it } from "vitest";
import { MISSING_AGENT, THROWING_AGENT, expectCliError, useTempDir } from "./__fixtures__/test-helpers.js";
import { EXIT_CODES } from "./exit-codes.js";
import { runTurnCommand } from "./turn-command.js";

const temp = useTempDir();

describe("runTurnCommand — fixture validation runs before agent resolution", () => {
  it.each([
    ["an unsupported fixture format", { format: "not.the.right.format" }, 16000, "unsupported fixture format"],
    ["a capture-config mismatch", { format: "syrinx.fixture.v1" }, 24000, "mono 16 kHz"],
    ["a missing fixture file", undefined, 16000, "fixture not found"],
  ])("refuses %s as USAGE, without ever resolving --agent", async (_name, sidecar, sampleRateHz, message) => {
    const inputPath = temp("fixture.json");
    const audio = { sampleRateHz, channels: 1, encoding: "pcm_s16le" };
    if (sidecar) await writeFile(inputPath, JSON.stringify({ ...sidecar, audioFile: "captured.wav", audio }));
    await expectCliError(
      () => runTurnCommand({ inputPath, agentSpec: "unresolved-if-reached#nope" }),
      EXIT_CODES.USAGE,
      message,
    );
  });
});

describe("runTurnCommand — --agent resolution", () => {
  it.each([
    ["USAGE for an unresolvable --agent module once the fixture itself is fine", MISSING_AGENT, EXIT_CODES.USAGE, []],
    [
      "CONFIG when the --agent module resolves but throws constructing a session",
      THROWING_AGENT,
      EXIT_CODES.CONFIG,
      ["FAKE_AGENT_API_KEY"],
    ],
  ])("reports %s", async (_name, agentSpec, exitCode, named) => {
    const inputPath = temp("input.wav");
    await writeFile(inputPath, Buffer.from([]));
    await expectCliError(() => runTurnCommand({ inputPath, agentSpec }), exitCode, ...named);
  });
});
