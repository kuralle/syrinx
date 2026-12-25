#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

cp node_modules/@evan/opus/wasm/simd.wasm wasm/opus_simd.wasm
cp node_modules/@evan/opus/LICENSE wasm/opus_simd.LICENSE
chmod 644 wasm/opus_simd.wasm wasm/opus_simd.LICENSE

node -e '
const fs = require("node:fs");
const base64 = fs.readFileSync("wasm/opus_simd.wasm").toString("base64");
fs.writeFileSync("src/opus-bytes.ts", `export const OPUS_WASM_BASE64 =\n  "${base64}";\n`);
'

wc -c wasm/opus_simd.wasm
