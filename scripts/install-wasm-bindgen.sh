#!/usr/bin/env bash
# Build the wasm-bindgen CLI that packages/core-rust/Cargo.lock names, from crates.io, for an Android
# build. wasm-pack uses a wasm-bindgen of the right version from PATH and only otherwise downloads a
# prebuilt one, which F-Droid doesn't allow. The prebuilt one also writes its git commit into the
# WASM, so the release, its daily check and F-Droid all have to run this. See docs/fdroid.md.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version="$(sed -n '/^name = "wasm-bindgen"$/{n;s/^version = "\(.*\)"$/\1/p;}' "$root/packages/core-rust/Cargo.lock")"
[ -n "$version" ] || { echo "no wasm-bindgen in packages/core-rust/Cargo.lock" >&2; exit 1; }

# --locked: newer dependencies (walrus) change the WASM.
cargo install "wasm-bindgen-cli@$version" --locked

# wasm-pack would download the prebuilt one without a word if this isn't the one it finds.
found="$(wasm-bindgen --version || true)"
[ "$found" = "wasm-bindgen $version" ] || {
	echo "PATH has '${found:-no wasm-bindgen}', not the $version just installed: put cargo's bin directory first" >&2
	exit 1
}
