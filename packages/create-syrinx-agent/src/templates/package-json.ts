import { SYRINX_VERSION } from "../version.js";

import type { ResolvedOptions } from "../options.js";
import { STT_STAGE_PROVIDERS } from "../providers/stt.js";
import { TTS_STAGE_PROVIDERS } from "../providers/tts.js";
import { REASONER_PROVIDERS } from "../providers/reasoner.js";
import { REALTIME_PROVIDERS } from "../providers/realtime.js";
import { VAD_SIDECAR_PROVIDERS, ENDPOINTING_SIDECAR_PROVIDERS } from "../providers/vad-endpointing.js";

function transportPackage(): Readonly<Record<string, string>> {
  return { "@kuralle-syrinx/server-websocket": SYRINX_VERSION, ws: "^8.21.0" };
}

export function collectDependencies(opts: ResolvedOptions): Record<string, string> {
  const deps: Record<string, string> = {
    "@kuralle-syrinx/core": SYRINX_VERSION,
    dotenv: "^16.6.1",
    ...transportPackage(),
  };

  if (opts.mode === "cascade") {
    const stt = STT_STAGE_PROVIDERS[opts.stt];
    const tts = TTS_STAGE_PROVIDERS[opts.tts];
    const reasoner = REASONER_PROVIDERS[opts.reasoner];
    deps[stt.packageName] = stt.packageVersion;
    deps[tts.packageName] = tts.packageVersion;
    deps["@kuralle-syrinx/aisdk"] = SYRINX_VERSION;
    deps[reasoner.packageName] = reasoner.packageVersion;
    Object.assign(deps, reasoner.extraPackages);
    if (opts.runtime === "cloudflare") Object.assign(deps, reasoner.workerHost?.extraPackages);
    const vad = opts.vad && VAD_SIDECAR_PROVIDERS[opts.vad];
    if (vad) deps[vad.packageName] = vad.packageVersion;
    const eos = opts.endpointing && ENDPOINTING_SIDECAR_PROVIDERS[opts.endpointing];
    if (eos) deps[eos.packageName] = eos.packageVersion;
  } else {
    const realtime = REALTIME_PROVIDERS[opts.realtime];
    deps["@kuralle-syrinx/realtime"] = SYRINX_VERSION;
    deps["@kuralle-syrinx/ws"] = SYRINX_VERSION;
    deps[realtime.packageName] = realtime.packageVersion;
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
    dependencies["@kuralle-syrinx/cf-agents"] = SYRINX_VERSION;
    dependencies["agents"] = "^0.38.1";
    dependencies["ai"] = "^7.0.0";
    devDependencies["@cloudflare/workers-types"] = "^5.20260729.1";
    devDependencies["wrangler"] = "^4.177.0";
    dependencies["@kuralle-syrinx/ws"] = SYRINX_VERSION;
    scripts["dev:worker"] = "wrangler dev";
    scripts["deploy"] = "wrangler deploy";
    scripts["check:wrangler-dry-run"] = "wrangler deploy --dry-run";
  }

  const pkg = {
    name: opts.name,
    version: "0.0.1",
    private: true,
    type: "module",
    license: "MIT",
    scripts,
    dependencies: sortKeys({ ...dependencies, "@kuralle-syrinx/cli": SYRINX_VERSION }),
    devDependencies: sortKeys(devDependencies),
  };

  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function sortKeys(obj: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(obj).sort()) out[key] = obj[key] as string;
  return out;
}
