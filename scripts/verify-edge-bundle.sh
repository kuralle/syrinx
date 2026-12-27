#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="$ROOT/.edge-build"
OUT_FILE="$OUT_DIR/worker.js"
META_FILE="$OUT_DIR/worker.meta.json"
PROVIDER_OUT_FILE="$OUT_DIR/provider-cartesia.js"
VAD_OUT_FILE="$OUT_DIR/silero-vad.js"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

bundle() {
  pnpm --dir "$ROOT" --filter @kuralle-syrinx/server-workers exec esbuild "$@" \
    --bundle \
    --format=esm \
    --platform=browser \
    --conditions=workerd,worker,browser \
    '--external:*.wasm' \
    '--external:node:*' \
    '--external:cloudflare:*' \
    '--external:path' \
    --log-level=warning
}

bundle "$ROOT/packages/server-workers/src/worker.ts" --outfile="$OUT_FILE" --metafile="$META_FILE"
bundle "$ROOT/packages/cartesia/src/index.ts" --outfile="$PROVIDER_OUT_FILE"
bundle "$ROOT/packages/silero-vad/src/workers.ts" --outfile="$VAD_OUT_FILE"

for pattern in 'from "ws"' 'onnxruntime-node' 'onnxruntime-web' 'node:net' 'node:http' 'node:tls' 'createServer(' '.handleUpgrade(' 'WebAssembly.Module('; do
  if grep -Fq "$pattern" "$OUT_FILE" "$PROVIDER_OUT_FILE" "$VAD_OUT_FILE"; then
    echo "edge bundle contains forbidden pattern: $pattern" >&2
    exit 1
  fi
done

if grep -Fq 'getBuiltinModule' "$PROVIDER_OUT_FILE" "$VAD_OUT_FILE"; then
  echo "provider or VAD edge bundle loads Node built-ins" >&2
  exit 1
fi

if grep -Fq 'node:fs' "$PROVIDER_OUT_FILE" "$VAD_OUT_FILE"; then
  echo "provider or VAD edge bundle imports node:fs" >&2
  exit 1
fi

node - "$META_FILE" "$ROOT/packages/server-workers" <<'NODE'
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { inputs } = require(process.argv[2]);
const optionalTelemetry = /node_modules\/ai\/dist\/[^/]+\.js$/;
const builtinLoaders = Object.keys(inputs)
  .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
  .filter((file) => {
    const calls = readFileSync(resolve(process.argv[3], file), "utf8").match(/(\?\.)?getBuiltinModule(\?\.\()?/g) ?? [];
    return optionalTelemetry.test(file) ? calls.some((call) => call !== "?.getBuiltinModule?.(") : calls.length > 0;
  });
if (builtinLoaders.length > 0) {
  console.error(`edge bundle loads Node built-ins: ${builtinLoaders.join(", ")}`);
  process.exit(1);
}
const firstParty = Object.entries(inputs).filter(([file]) => !file.includes("node_modules/"));
const offenders = firstParty
  .filter(([, input]) => input.imports.some((imported) => /^(node:)?fs(\/|$)/.test(imported.path)))
  .map(([file]) => file);
const hostLoaders = firstParty
  .map(([file]) => file)
  .filter((file) => /media-wasm\/src\/(node|browser|wasm-bytes|node-wasm|opus-node|opus-browser|opus-bytes)\.ts$/.test(file));
if (offenders.length > 0 || hostLoaders.length > 0) {
  console.error(`edge bundle pulls Node or browser code: ${[...offenders, ...hostLoaders].join(", ")}`);
  process.exit(1);
}
NODE

for module in syrinx_media.wasm opus_simd.wasm silero_vad.wasm turn_model.wasm; do
  if ! grep -Fq "$module\"" "$OUT_FILE"; then
    echo "edge bundle does not import $module as a WebAssembly module" >&2
    exit 1
  fi
done

if ! grep -Fq 'silero_vad.wasm"' "$VAD_OUT_FILE"; then
  echo "VAD edge bundle does not import silero_vad.wasm as a WebAssembly module" >&2
  exit 1
fi

echo "edge bundle clean: $OUT_FILE $PROVIDER_OUT_FILE $VAD_OUT_FILE"
