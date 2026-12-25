import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CliError } from "./exit-codes.js";
import { resolveOptions, type RawFlags } from "./options.js";
import { buildFileMap, writeProject } from "./write-project.js";

const SLICE: RawFlags = { stt: "deepgram", reasoner: "aisdk", tts: "cartesia", transport: "browser" };

function project(flags: RawFlags = SLICE) {
  const files = buildFileMap(resolveOptions(flags, ["x"]));
  return {
    files,
    paths: files.map((f) => f.relPath),
    content: (relPath: string) => files.find((f) => f.relPath === relPath)?.content as string,
  };
}

function expectContains(content: string, ...parts: string[]): void {
  for (const part of parts) expect(content).toContain(part);
}

describe("buildFileMap — the cascade slice (deepgram/aisdk/cartesia/browser)", () => {
  const slice = project();
  const pkg = JSON.parse(slice.content("package.json")) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
  };

  it("emits exactly the node-runtime file set — no Cloudflare artifacts, no smoke.wav check that can never pass", () => {
    expect([...slice.paths].sort()).toEqual([
      ".env.example",
      "AGENTS.md",
      "package.json",
      "scripts/dev-server.ts",
      "src/agent.ts",
      "tsconfig.json",
    ]);
  });

  it("package.json depends on exactly the chosen providers, not the whole matrix", () => {
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      "@ai-sdk/openai",
      "@kuralle-syrinx/aisdk",
      "@kuralle-syrinx/cartesia",
      "@kuralle-syrinx/cli",
      "@kuralle-syrinx/core",
      "@kuralle-syrinx/deepgram",
      "@kuralle-syrinx/server-websocket",
      "ai",
      "dotenv",
      "ws",
    ]);
  });

  it(".env.example names exactly the required keys for this combination", () => {
    const env = slice.content(".env.example");
    expectContains(env, "DEEPGRAM_API_KEY=", "CARTESIA_API_KEY=", "CARTESIA_VOICE_ID=", "OPENAI_API_KEY=");
    expect(env).not.toContain("ELEVENLABS_API_KEY");
  });

  it("src/agent.ts loads .env and wires the chosen stage plugins with provider_stt endpointing", () => {
    expectContains(
      slice.content("src/agent.ts"),
      "loadEnv()",
      "DeepgramSTTPlugin",
      "CartesiaTTSPlugin",
      "fromStreamText",
      'endpointingOwner: "provider_stt"',
    );
  });

  it("AGENTS.md states plainly what this generator's checks cannot verify", () => {
    expectContains(slice.content("AGENTS.md"), "CANNOT verify", "barge-in", "tsx");
  });

  it("runs the shipped CLI checks under tsx, because a .ts --agent target needs it", () => {
    expect(pkg.scripts["check:text"]).toContain("tsx ");
    expect(pkg.scripts["check:turn"]).toContain("tsx ");
  });
});

describe("buildFileMap — other shapes", () => {
  it.each<[string, RawFlags, string[]]>([
    [
      "--endpointing sets smart_turn ownership and registers the eos plugin",
      { ...SLICE, endpointing: "pipecat-smart-turn" },
      ['endpointingOwner: "smart_turn"', "PipecatEOSPlugin"],
    ],
    [
      "realtime (speech-to-speech) mode emits RealtimeBridge wiring, not STT/TTS stages",
      { realtime: "grok" },
      ["RealtimeBridge", "fromGrokRealtime", 'endpointingOwner: "timer"'],
    ],
  ])("%s", (_name, flags, parts) => {
    expectContains(project(flags).content("src/agent.ts"), ...parts);
  });

  it("--runtime cloudflare additionally emits src/index.ts and wrangler.jsonc", () => {
    const worker = project({ ...SLICE, runtime: "cloudflare" });
    expect(worker.paths).toContain("wrangler.jsonc");
    expectContains(worker.content("src/index.ts"), "withVoice", 'transport: "edge"');
  });

  it("refuses --runtime cloudflare --transport smartpbx (no such binding in cf-agents)", () => {
    const build = () => project({ ...SLICE, transport: "smartpbx", runtime: "cloudflare" });
    expect(build).toThrow(CliError);
    expect(build).toThrow(/no smartpbx transport binding/);
  });

  it.each<[string, RawFlags]>([
    ["--reasoner kuralle", { ...SLICE, reasoner: "kuralle" }],
    ["--endpointing vap", { ...SLICE, endpointing: "vap" }],
  ])("%s refuses cleanly as not yet implemented", (flag, flags) => {
    expect(() => project(flags)).toThrow(`${flag} is not yet implemented`);
  });
});

describe("writeProject", () => {
  it("writes every file to the target directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "create-syrinx-agent-write-"));
    onTestFinished(() => rm(root, { recursive: true, maxRetries: 3, force: true }).catch(() => {}));
    const targetDir = join(root, "generated");
    const { files } = project();
    await writeProject(targetDir, files);

    for (const { relPath, content } of files) {
      expect(await readFile(join(targetDir, relPath), "utf8"), relPath).toBe(content);
    }
    expect(JSON.parse(await readFile(join(targetDir, "package.json"), "utf8"))).toHaveProperty("name");
    expect(await readFile(join(targetDir, "src/agent.ts"), "utf8")).toContain("createAgent");
  });
});
