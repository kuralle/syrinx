import { mkdir, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { FIXTURES, useTempDir } from "./__fixtures__/test-helpers.js";
import { CLI_VERSION, checkCoreVersionSkew, majorOf, resolveInstalledPackageVersion } from "./version.js";

const temp = useTempDir();

describe("majorOf", () => {
  it("takes the first dot-separated component", () => {
    expect(majorOf("4.3.0")).toBe("4");
    expect(majorOf("10.0.0-beta.1")).toBe("10");
  });
});

describe("resolveInstalledPackageVersion", () => {
  it("finds a package's declared version by walking up from its resolved entry file", async () => {
    const pkg = (...segments: string[]) => temp("node_modules", "@fake", "pkg", ...segments);
    await mkdir(pkg(), { recursive: true });
    await writeFile(pkg("package.json"), JSON.stringify({ name: "@fake/pkg", version: "1.2.3", main: "./index.js" }));
    await writeFile(pkg("index.js"), "module.exports = {};\n");
    expect(resolveInstalledPackageVersion("@fake/pkg", temp())?.version).toBe("1.2.3");
  });

  it("returns undefined when the package is not installed", () => {
    expect(resolveInstalledPackageVersion("@fake/does-not-exist", temp())).toBeUndefined();
  });

  it("resolves the real @kuralle-syrinx/core installed in this workspace", () => {
    expect(resolveInstalledPackageVersion("@kuralle-syrinx/core", FIXTURES)?.version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("checkCoreVersionSkew", () => {
  it("reports no mismatch against this workspace's own core (same lockstep version as the CLI)", () => {
    expect(checkCoreVersionSkew(FIXTURES)).toMatchObject({
      coreResolved: true,
      mismatch: false,
      cliVersion: CLI_VERSION,
    });
  });
});
