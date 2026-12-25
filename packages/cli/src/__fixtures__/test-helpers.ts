import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect } from "vitest";
import { CliError } from "../exit-codes.js";

export const FIXTURES = dirname(fileURLToPath(import.meta.url));
export const GOOD_AGENT = `${join(FIXTURES, "good-text-agent.mjs")}#createSession`;
export const MISSING_AGENT = join(FIXTURES, "does-not-exist.mjs");
export const THROWING_AGENT = join(FIXTURES, "throwing-agent.mjs");

export async function expectCliError(run: () => unknown, exitCode: number, ...messageParts: string[]): Promise<void> {
  const err = await Promise.resolve()
    .then(run)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CliError);
  expect((err as CliError).exitCode).toBe(exitCode);
  for (const part of messageParts) expect((err as CliError).message).toContain(part);
}

export function useTempDir(): (...segments: string[]) => string {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "syrinx-cli-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, maxRetries: 3, force: true }).catch(() => {});
  });
  return (...segments) => join(root, ...segments);
}
