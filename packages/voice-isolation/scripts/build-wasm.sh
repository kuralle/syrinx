#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

curl -fsSL -o rust/nearfield.onnx https://raw.githubusercontent.com/ground-state-foundry/nearfield/v2.3.1/src/nearfield/nearfield-v2.3.1.onnx
echo "9dc6dfd7ad45b22b20a5de58bb56bcd3865faabc2afc8b6c3ef8a2d6833c293d  rust/nearfield.onnx" | shasum -a 256 -c -
uv run --no-project --with onnx==1.19.0 --with numpy==2.2.6 python scripts/pack-weights.py rust/nearfield.onnx rust/weights.bin

RUSTFLAGS="-C target-feature=+simd128,+relaxed-simd -C link-arg=-zstack-size=131072" \
  cargo build --release --target wasm32-unknown-unknown \
  --manifest-path rust/Cargo.toml --target-dir rust/target

wasm-opt -O3 \
  --enable-simd --enable-relaxed-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
  --enable-multivalue --enable-mutable-globals --enable-reference-types \
  --strip-debug --strip-producers \
  rust/target/wasm32-unknown-unknown/release/voice_isolation.wasm \
  -o wasm/voice_isolation.wasm

wc -c wasm/voice_isolation.wasm
