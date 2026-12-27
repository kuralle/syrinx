#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

curl -fsSL -o rust/weights.safetensors https://huggingface.co/p99lab/turn-1-mini/resolve/main/turn-1-mini.int8.safetensors
echo "12d1766b9230e2d9160e1316f379d08481ccbb559d5dea7a321196756c5cb6bf  rust/weights.safetensors" | shasum -a 256 -c -
python3 -I scripts/pack-weights.py rust/weights.safetensors rust/weights.bin

RUSTFLAGS="-C target-feature=+simd128,+relaxed-simd -C link-arg=-zstack-size=131072" \
  cargo build --release --target wasm32-unknown-unknown \
  --manifest-path rust/Cargo.toml --target-dir rust/target

wasm-opt -O3 \
  --enable-simd --enable-relaxed-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
  --enable-multivalue --enable-mutable-globals --enable-reference-types \
  --strip-debug --strip-producers \
  rust/target/wasm32-unknown-unknown/release/turn_model.wasm \
  -o wasm/turn_model.wasm

wc -c wasm/turn_model.wasm
