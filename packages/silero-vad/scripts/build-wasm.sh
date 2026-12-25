#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

node scripts/extract-weights.mjs

RUSTFLAGS="-C target-feature=+simd128 -C link-arg=-zstack-size=65536" \
  cargo build --release --target wasm32-unknown-unknown \
  --manifest-path rust/Cargo.toml --target-dir rust/target

mkdir -p wasm
wasm-opt -O3 \
  --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-multivalue \
  --enable-mutable-globals --enable-reference-types \
  --strip-debug --strip-producers \
  rust/target/wasm32-unknown-unknown/release/silero_vad.wasm \
  -o wasm/silero_vad.wasm

node -e '
const wasm = new WebAssembly.Module(require("node:fs").readFileSync("wasm/silero_vad.wasm"));
const imports = WebAssembly.Module.imports(wasm);
if (imports.length !== 0) throw new Error(`unexpected host imports: ${JSON.stringify(imports)}`);
console.log(`imports: 0, exports: ${WebAssembly.Module.exports(wasm).map(({ name }) => name).join(", ")}`);
'

wc -c wasm/silero_vad.wasm
