#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

RUSTFLAGS="-C target-feature=+simd128 -C link-arg=-zstack-size=32768" \
  cargo build --release --target wasm32-unknown-unknown \
  --manifest-path rust/Cargo.toml --target-dir rust/target

wasm-opt -O3 \
  --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-multivalue \
  --enable-mutable-globals --enable-reference-types \
  --strip-debug --strip-producers \
  rust/target/wasm32-unknown-unknown/release/syrinx_media.wasm \
  -o wasm/syrinx_media.wasm

node -e '
const fs = require("node:fs");
const base64 = fs.readFileSync("wasm/syrinx_media.wasm").toString("base64");
fs.writeFileSync("src/wasm-bytes.ts", `export const WASM_BASE64 =\n  "${base64}";\n`);
'

wc -c wasm/syrinx_media.wasm
