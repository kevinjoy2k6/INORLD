#!/usr/bin/env bash
# Build the Rust simulation core to wasm32-unknown-unknown.
#
# Build-time only: rustup + the wasm32-unknown-unknown target. The committed
# artifact in dist/ is what the tests and any future host load, so the game
# itself never needs a Rust toolchain.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo not found. Install with:" >&2
  echo "  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal" >&2
  echo "  rustup target add wasm32-unknown-unknown" >&2
  exit 1
fi

cargo build --release --target wasm32-unknown-unknown
mkdir -p dist
cp target/wasm32-unknown-unknown/release/inorld_core.wasm dist/inorld_core.wasm
ls -l dist/inorld_core.wasm
