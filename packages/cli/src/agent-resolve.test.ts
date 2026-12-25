import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FIXTURES,
  GOOD_AGENT,
  MISSING_AGENT,
  THROWING_AGENT,
  expectCliError,
} from "./__fixtures__/test-helpers.js";
import { resolveAgentFactory } from "./agent-resolve.js";
import { EXIT_CODES } from "./exit-codes.js";

describe("resolveAgentFactory", () => {
  it("resolves a named export and the factory builds a real session", async () => {
    const resolved = await resolveAgentFactory(GOOD_AGENT, FIXTURES);
    expect(resolved.label).toContain("createSession");
    const session = await resolved.factory();
    expect(typeof session.start).toBe("function");
    await session.close();
  });

  it.each([
    ["a module that does not exist", MISSING_AGENT, []],
    [
      "a requested export that is not callable, naming the export it looked for",
      `${join(FIXTURES, "no-callable-export.mjs")}#notAFunction`,
      ["notAFunction", "(none)"],
    ],
    ["an empty --agent spec (no module path)", "#justAnExport", []],
  ])("refuses %s, as USAGE", async (_name, spec, named) => {
    await expectCliError(() => resolveAgentFactory(spec, FIXTURES), EXIT_CODES.USAGE, ...named);
  });

  it("resolves fine but classifies a construction-time throw as CONFIG, not USAGE", async () => {
    const resolved = await resolveAgentFactory(THROWING_AGENT, FIXTURES);
    await expectCliError(() => resolved.factory(), EXIT_CODES.CONFIG, "FAKE_AGENT_API_KEY");
  });
});
