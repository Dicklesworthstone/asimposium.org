#!/usr/bin/env bash
# Build the local reader and the upstream reference CLI from the same sources.
# Dependencies are exactly the three path crates in fln-wasm's normal graph.
set -euo pipefail
umask 077
revision=360cd5e1f9b57ee9ea9782f9c0fd2c035645350a
project=$(cd "${FRANKEN_LEAN_ROOT:-/dp/franken_lean}" && pwd -P)
export RUSTUP_TOOLCHAIN=nightly-2026-12-12
target=wasm32-wasip1
sysroot=${WASI_SYSROOT:-$(rustc --print sysroot)}
[[ -d "$sysroot/lib/rustlib/$target/lib" ]] || {
  echo "Missing $target for $RUSTUP_TOOLCHAIN. Install the target or set WASI_SYSROOT." >&2
  exit 78
}
git -C "$project" cat-file -e "$revision^{commit}"
sysroot=$(cd "$sysroot" && pwd -P)
work=$(mktemp -d "/data/tmp/fln-reader-${revision:0:9}.XXXXXXXX")
echo "Local build directory $work" >&2
cp "$(dirname "$0")/reader.rs" "$work/"
cd "$work" || exit 1
mkdir src
git -C "$project" archive "$revision" -- crates/fln-{hash,core,checker,wasm} LICENSE SUITE.lock rust-toolchain.toml | tar -x -C src
# The rest of the upstream development workspace requires separate sibling
# repositories. Keep its test-only dependencies out of the offline build.
cat > Cargo.toml <<'TOML'
[package]
name = "fln-wasm"
version = "0.0.0"
edition = "2024"
publish = false
[lib]
path = "src/crates/fln-wasm/src/lib.rs"
[[bin]]
name = "fln-wasm-judge"
path = "src/crates/fln-wasm/src/bin/fln-wasm-judge.rs"
[[bin]]
name = "reader"
path = "reader.rs"
[dependencies]
fln-core = {path = "src/crates/fln-core"}
fln-checker = {path = "src/crates/fln-checker"}
fln-hash = {path = "src/crates/fln-hash"}
TOML
export CARGO_TARGET_WASM32_WASIP1_RUSTFLAGS="--sysroot=$sysroot -C link-arg=--max-memory=268435456 --remap-path-prefix=$work=/frankenlean"
cargo generate-lockfile --offline
build_reader() {
  local command=(cargo build --offline --locked --release --bins -j 1 "$@")
  if command -v rch >/dev/null; then
    rch exec -- "${command[@]}"
  else
    "${command[@]}"
  fi
}
build_reader --target "$target" --target-dir out
sha256sum "out/$target/release/"{reader,fln-wasm-judge}.wasm
if [[ ${WITH_NATIVE:-0} == 1 ]]; then
  build_reader --target-dir native
  sha256sum "native/release/reader" >&2
  printf '%s\n' "$work/native/release/reader" >&2
fi
printf '%s\n' "$work/out/$target/release/reader.wasm"
