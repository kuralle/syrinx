import { describe, expect, it } from "vitest";
import { GOOD_AGENT } from "./__fixtures__/test-helpers.js";
import { main } from "./cli.js";
import { EXIT_CODES } from "./exit-codes.js";

async function run(...argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await main(argv, { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) });
  return { code, stdout, stderr: stderr.join("\n") };
}

async function runJson(...argv: string[]) {
  const { stdout, ...rest } = await run(...argv, "--json");
  expect(stdout).toHaveLength(1);
  return { ...rest, output: JSON.parse(stdout[0]!) as Record<string, unknown> };
}

describe("main — global flags", () => {
  it.each([
    ["--help", ["--help"]],
    ["no arguments", []],
  ])("%s prints usage to stdout and exits SUCCESS", async (_name, argv) => {
    const { code, stdout } = await run(...argv);
    expect(code).toBe(EXIT_CODES.SUCCESS);
    expect(stdout.join("\n")).toContain("USAGE");
    expect(stdout.join("\n")).toContain("EXIT CODES");
  });

  it("--version prints just the version and exits SUCCESS", async () => {
    const { code, stdout } = await run("--version");
    expect(code).toBe(EXIT_CODES.SUCCESS);
    expect(stdout).toEqual([expect.stringMatching(/^\d+\.\d+\.\d+/)]);
  });
});

describe("main — usage errors", () => {
  it.each([
    ["an unknown command", ["frobnicate"], ""],
    ["turn without --in", ["turn", "--agent", "whatever#x"], ""],
    [
      "turn without --agent (the CLI brings no provider of its own)",
      ["turn", "--in", "/tmp/whatever.wav"],
      "--agent",
    ],
    [
      "turn --agent pointing at a nonexistent module, naming what could not be resolved",
      ["turn", "--in", "/tmp/whatever.wav", "--agent", "./does/not/exist.ts#nope"],
      "does/not/exist.ts",
    ],
    ["text without a message", ["text", "--agent", "whatever#x"], ""],
    ["text without --agent", ["text", "hi"], "--agent"],
  ])("%s exits USAGE and, with --json, stays parseable on stdout with no stack trace", async (_name, argv, named) => {
    const { code, output, stderr } = await runJson(...argv);
    expect(code).toBe(EXIT_CODES.USAGE);
    expect(output).toMatchObject({ ok: false, error: { code: "USAGE", message: expect.stringContaining(named) } });
    expect(stderr).not.toContain("at ");
  });

  it("without --json, an unknown command prints nothing to stdout and the error to stderr", async () => {
    const { code, stdout, stderr } = await run("frobnicate");
    expect(code).toBe(EXIT_CODES.USAGE);
    expect(stdout).toHaveLength(0);
    expect(stderr).toContain("frobnicate");
  });

  it.each([
    ["console is rejected — this CLI is not a console", ["console"]],
    ["chat is rejected — this CLI is not a console", ["chat"]],
    ["listen is rejected — this CLI is not a console", ["listen"]],
    ["an unrecognised flag does not throw past the CLI", ["doctor", "--not-a-real-flag"]],
  ])("%s: exits USAGE", async (_name, argv) => {
    expect((await run(...argv)).code).toBe(EXIT_CODES.USAGE);
  });
});

describe("main — end to end through --agent, no live provider", () => {
  it("text --agent <fixture> resolves the caller's own module and drives a real turn", async () => {
    const { code, output } = await runJson("text", "hi", "--agent", GOOD_AGENT);
    expect(code).toBe(EXIT_CODES.SUCCESS);
    expect(output).toMatchObject({
      ok: true,
      reply: "Hello from the fake agent.",
      agent: expect.stringContaining("createSession"),
    });
  });
});

describe("main — doctor", () => {
  it("doctor --json emits one parseable object and always exits SUCCESS", async () => {
    const { code, output } = await runJson("doctor");
    expect(code).toBe(EXIT_CODES.SUCCESS);
    expect(output).toMatchObject({ ok: true, verb: "doctor" });
  });

  it("doctor without --json prints a human summary, not JSON", async () => {
    const { code, stdout } = await run("doctor");
    expect(code).toBe(EXIT_CODES.SUCCESS);
    expect(() => JSON.parse(stdout[0]!)).toThrow();
  });
});
