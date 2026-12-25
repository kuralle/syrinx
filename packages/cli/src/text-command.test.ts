import { describe, it } from "vitest";
import { MISSING_AGENT, THROWING_AGENT, expectCliError } from "./__fixtures__/test-helpers.js";
import { EXIT_CODES } from "./exit-codes.js";
import { runTextCommand } from "./text-command.js";

describe("runTextCommand", () => {
  it.each([
    ["an unresolvable --agent as USAGE", MISSING_AGENT, EXIT_CODES.USAGE],
    ["CONFIG when the agent module throws constructing a session", THROWING_AGENT, EXIT_CODES.CONFIG],
  ])("reports %s", async (_name, agentSpec, exitCode) => {
    await expectCliError(() => runTextCommand({ message: "hi", agentSpec }), exitCode);
  });
});
