import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { VoiceAgentSession } from "@kuralle-syrinx/core";

import { CliError, EXIT_CODES } from "./exit-codes.js";
import type { SessionFactory } from "./turn-runner.js";

export interface ResolvedAgent {
  readonly factory: SessionFactory;
  readonly label: string;
}

export async function resolveAgentFactory(spec: string, baseDir: string): Promise<ResolvedAgent> {
  const [modulePath, exportName] = spec.split("#");
  if (!modulePath) {
    throw new CliError(EXIT_CODES.USAGE, `--agent needs a module path, got: ${spec}`);
  }

  const abs = isAbsolute(modulePath) ? modulePath : resolve(baseDir, modulePath);
  const url = pathToFileURL(abs).href;

  let mod: Record<string, unknown>;
  try {
    mod = (await import(url)) as Record<string, unknown>;
  } catch (err) {
    throw new CliError(EXIT_CODES.USAGE, `could not load --agent module "${modulePath}" (resolved to ${abs}): ${err instanceof Error ? err.message : String(err)}`);
  }

  const picked = exportName ? mod[exportName] : (mod["default"] ?? mod["createSession"]);
  if (typeof picked !== "function") {
    const available = Object.keys(mod).filter((k) => typeof mod[k] === "function");
    throw new CliError(
      EXIT_CODES.USAGE,
      `${abs} has no callable export ${exportName ? `"${exportName}"` : "(default or createSession)"}. ` +
        `Callable exports: ${available.length > 0 ? available.join(", ") : "(none)"}`,
    );
  }

  const factory = picked as SessionFactory;
  const label = `${modulePath}${exportName ? `#${exportName}` : ""}`;

  return {
    label,
    factory: async (): Promise<VoiceAgentSession> => {
      try {
        return await factory();
      } catch (err) {
        throw new CliError(
          EXIT_CODES.CONFIG,
          `--agent ${label} failed to construct a session: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  };
}
