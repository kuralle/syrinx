import { describe, expect, it } from "vitest";
import { FIXTURES as cwd, GOOD_AGENT, MISSING_AGENT } from "./__fixtures__/test-helpers.js";
import { runDoctor } from "./doctor.js";

describe("runDoctor", () => {
  it("never echoes key values, only presence", async () => {
    const report = await runDoctor({
      cwd,
      env: { OPENAI_API_KEY: "sk-super-secret-value", DEEPGRAM_API_KEY: undefined },
    });
    expect(JSON.stringify(report)).not.toContain("sk-super-secret-value");
    expect(report.wellKnownProviderKeys.OPENAI_API_KEY).toBe(true);
    expect(report.wellKnownProviderKeys.DEEPGRAM_API_KEY).toBe(false);
  });

  it("treats a blank/whitespace-only key as absent", async () => {
    const report = await runDoctor({ cwd, env: { OPENAI_API_KEY: "   " } });
    expect(report.wellKnownProviderKeys.OPENAI_API_KEY).toBe(false);
  });

  it("reports the installed @kuralle-syrinx/core version from this workspace", async () => {
    const report = await runDoctor({ cwd, env: {} });
    expect(report.core.resolved).toBe(true);
    expect(report.core.majorMismatch).toBe(false);
  });

  it("without --agent, reports no fixed provider requirement — just informational keys", async () => {
    const report = await runDoctor({ cwd, env: {} });
    expect(report.agent).toBeNull();
    expect(report.summary).not.toMatch(/deepgram|cartesia|openai/i);
  });

  it("with --agent, resolves and reports the specific agent instead of a hardcoded set", async () => {
    const ok = await runDoctor({ cwd, env: {}, agentSpec: GOOD_AGENT });
    expect(ok.agent?.resolved).toBe(true);
    expect(ok.agent?.label).toContain("createSession");

    const bad = await runDoctor({ cwd, env: {}, agentSpec: MISSING_AGENT });
    expect(bad.agent?.resolved).toBe(false);
    expect(bad.agent?.error).toBeTruthy();
  });
});
