import { GENERATOR_VERSION } from "../version.js";

import type { ResolvedOptions } from "../options.js";
import { STT_STAGE_PROVIDERS } from "../providers/stt.js";
import { TTS_STAGE_PROVIDERS } from "../providers/tts.js";
import { REASONER_PROVIDERS } from "../providers/reasoner.js";
import { REALTIME_PROVIDERS } from "../providers/realtime.js";
import { VAD_SIDECAR_PROVIDERS, ENDPOINTING_SIDECAR_PROVIDERS } from "../providers/vad-endpointing.js";

const CORE_VERSION = `^${GENERATOR_VERSION}`;

function transportPackage(): Readonly<Record<string, string>> {
  return { "@kuralle-syrinx/server-websocket": CORE_VERSION, ws: "^8.21.0" };
}

export function collectDependencies(opts: ResolvedOptions): Record<string, string> {
  const deps: Record<string, string> = {
    "@kuralle-syrinx/core": CORE_VERSION,
    dotenv: "^16.6.1",
    ...transportPackage(),
  };

  if (opts.mode === "cascade") {
    const stt = STT_STAGE_PROVIDERS[opts.stt];
    const tts = TTS_STAGE_PROVIDERS[opts.tts];
    const reasoner = REASONER_PROVIDERS[opts.reasoner];
    if (stt) deps[stt.packageName] = stt.packageVersion;
    if (tts) deps[tts.packageName] = tts.packageVersion;
    deps["@kuralle-syrinx/aisdk"] = CORE_VERSION;
    if (reasoner) {
      deps[reasoner.packageName] = reasoner.packageVersion;
      Object.assign(deps, reasoner.extraPackages);
    }
    const vad = opts.vad !== undefined ? VAD_SIDECAR_PROVIDERS[opts.vad] : undefined;
    if (vad) deps[vad.packageName] = vad.packageVersion;
    const eos = opts.endpointing !== undefined ? ENDPOINTING_SIDECAR_PROVIDERS[opts.endpointing] : undefined;
    if (eos) deps[eos.packageName] = eos.packageVersion;
  } else {
    const realtime = REALTIME_PROVIDERS[opts.realtime];
    deps["@kuralle-syrinx/realtime"] = CORE_VERSION;
    deps["@kuralle-syrinx/ws"] = CORE_VERSION;
    if (realtime) deps[realtime.packageName] = realtime.packageVersion;
  }

  return deps;
}

export function buildPackageJson(opts: ResolvedOptions): string {
  const dependencies = collectDependencies(opts);
  const agentSpec = "./src/agent.ts#createAgent";

  const scripts: Record<string, string> = {
    dev: `tsx scripts/dev-server.ts --agent ${agentSpec}`,
    "check:typecheck": "tsc --noEmit",
    "check:text": `tsx node_modules/@kuralle-syrinx/cli/dist/index.js text "hello" --agent ${agentSpec} --json`,
    "check:turn": `tsx node_modules/@kuralle-syrinx/cli/dist/index.js turn --in test/fixtures/your-recording.json --agent ${agentSpec} --json`,
  };
  const devDependencies: Record<string, string> = {
    "@types/node": "^22.0.0",
    "@types/ws": "^8.18.1",
    tsx: "^4.20.0",
    typescript: "^5.7.0",
  };

  if (opts.runtime === "cloudflare") {
    dependencies["@kuralle-syrinx/cf-agents"] = CORE_VERSION;
    dependencies["agents"] = "0.19.0";
    dependencies["ai"] = "^7.0.0";
    devDependencies["@cloudflare/workers-types"] = "^4.20260625.1";
    devDependencies["wrangler"] = "4.105.0";
    scripts["check:wrangler-dry-run"] = "wrangler deploy --dry-run";
  }

  const pkg = {
    name: opts.name,
    version: "0.0.1",
    private: true,
    type: "module",
    license: "MIT",
    scripts,
    dependencies: sortKeys({ ...dependencies, "@kuralle-syrinx/cli": CORE_VERSION }),
    devDependencies: sortKeys(devDependencies),
  };

  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function sortKeys(obj: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(obj).sort()) out[key] = obj[key] as string;
  return out;
}
