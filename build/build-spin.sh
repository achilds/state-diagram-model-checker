#!/usr/bin/env bash
# Builds vendor/spin.wasm (wasm32-wasi) from vendor/spin-src.
# Needs: bison on the host, and docker (uses the official wasi-sdk image so
# nothing has to be installed). The container only sees the build directory.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
image="${WASI_SDK_IMAGE:-ghcr.io/webassembly/wasi-sdk:wasi-sdk-25}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cp "$root"/vendor/spin-src/Src/*.[chy] "$root"/build/wasi_compat.[ch] "$root"/build/termios.h "$work"/
(cd "$work" && bison -y -d -o y.tab.c spin.y)

docker run --rm --network none -u "$(id -u):$(id -g)" -v "$work":/work -w /work "$image" \
  sh -c '$CC -O2 -DNXT -w \
    -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_GETPID -D_WASI_EMULATED_PROCESS_CLOCKS \
    -I. -include wasi_compat.h *.c \
    -lwasi-emulated-signal -lwasi-emulated-getpid -lwasi-emulated-process-clocks \
    -Wl,-z,stack-size=4194304 -o spin.wasm'

cp "$work/spin.wasm" "$root/vendor/spin.wasm"
ls -la "$root/vendor/spin.wasm"
