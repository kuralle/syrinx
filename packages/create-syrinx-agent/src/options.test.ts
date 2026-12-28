import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CliError, EXIT_CODES } from "./exit-codes.js";
import { resolveOptions, warningsFor, type RawFlags } from "./options.js";

const SLICE: RawFlags = { stt: "deepgram", reasoner: "aisdk", tts: "cartesia", transport: "browser" };
const { transport: _transport, ...SLICE_WITHOUT_TRANSPORT } = SLICE;

describe("resolveOptions", () => {
  it.each<[string, RawFlags, string[], object]>([
    [
      "resolves the cascade slice with defaults (transport=browser, runtime=node)",
      SLICE_WITHOUT_TRANSPORT,
      ["my-agent"],
      {
        mode: "cascade",
        stt: "deepgram",
        tts: "cartesia",
        reasoner: "aisdk",
        transport: "browser",
        runtime: "node",
        name: "my-agent",
      },
    ],
    ["--name overrides the positional", { ...SLICE, name: "explicit-name" }, ["ignored-dir"], { name: "explicit-name" }],
    [
      "resolves a realtime (speech-to-speech) selection",
      { realtime: "grok" },
      ["x"],
      { mode: "realtime", realtime: "grok" },
    ],
    [
      "applies a preset, letting an explicit flag override one preset field",
      { preset: "phone", tts: "elevenlabs" },
      ["x"],
      { mode: "cascade", stt: "deepgram", tts: "elevenlabs", transport: "twilio" },
    ],
    [
      "lets --realtime replace the cascade of a preset",
      { preset: "phone", realtime: "realtime" },
      ["x"],
      { mode: "realtime", realtime: "realtime", transport: "twilio" },
    ],
    [
      "adds the VAD that the turn detector needs",
      { ...SLICE, endpointing: "turn-detector" },
      ["x"],
      { endpointing: "turn-detector", vad: "silero-vad" },
    ],
    [
      "maps --no-install / --dry-run to the resolved flags",
      { ...SLICE, "no-install": true, "dry-run": true },
      ["x"],
      { skipInstall: true, dryRun: true },
    ],
    [
      "writes to the path given, not to ./<name>",
      SLICE,
      ["/tmp/somewhere/my-agent"],
      { targetDir: "/tmp/somewhere/my-agent", name: "my-agent" },
    ],
    [
      "resolves a relative target against cwd, naming the project after its last segment",
      SLICE,
      ["nested/dir/agent"],
      { targetDir: resolve(process.cwd(), "nested/dir/agent"), name: "agent" },
    ],
    [
      "falls back to --name when no positional is given",
      { ...SLICE, name: "solo" },
      [],
      { targetDir: resolve(process.cwd(), "solo"), name: "solo" },
    ],
  ])("%s", (_name, flags, positionals, expected) => {
    expect(resolveOptions(flags, positionals)).toMatchObject(expected);
  });

  it.each<[string, RawFlags, string[], RegExp]>([
    [
      "refuses --realtime combined with --stt/--tts, naming both flags",
      { realtime: "realtime", stt: "deepgram", tts: "cartesia" },
      ["x"],
      /--stt and --tts/,
    ],
    ["refuses --realtime with a --reasoner it would ignore", { realtime: "realtime", reasoner: "kuralle" }, ["x"], /--reasoner/],
    ["lists every missing required cascade flag", {}, ["x"], /--stt, --tts, --reasoner/],
    ["requires a target directory or --name", SLICE, [], /target directory or --name/],
    [
      "rejects an unknown --stt value, listing the valid ones",
      { ...SLICE, stt: "not-a-provider" },
      ["x"],
      /--stt must be one of: deepgram, google, elevenlabs, grok/,
    ],
    ["rejects an unknown --preset", { preset: "not-a-preset" }, ["x"], /--preset must be one of/],
  ])("%s", (_name, flags, positionals, message) => {
    expect(() => resolveOptions(flags, positionals)).toThrow(message);
  });

  it("refuses --realtime combined with --stt alone as USAGE, naming only --stt", () => {
    try {
      resolveOptions({ realtime: "realtime", stt: "deepgram" }, ["x"]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(EXIT_CODES.USAGE);
      expect((err as CliError).message).toMatch(/--stt/);
      expect((err as CliError).message).not.toMatch(/--tts/);
    }
  });
});

describe("warningsFor", () => {
  it("warns on runtime=cloudflare + transport=telnyx, naming both", () => {
    const warnings = warningsFor(resolveOptions({ ...SLICE, transport: "telnyx", runtime: "cloudflare" }, ["x"]));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/cloudflare/);
    expect(warnings[0]).toMatch(/telnyx/);
  });

  it.each([
    ["the node+browser slice", SLICE],
    ["runtime=cloudflare + transport=browser", { ...SLICE, runtime: "cloudflare" }],
  ])("emits no warning for %s", (_name, flags) => {
    expect(warningsFor(resolveOptions(flags, ["x"]))).toEqual([]);
  });
});
