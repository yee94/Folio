#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT_DIR="${FOLIO_C_OUT:-$ROOT/build/bindings/c}"
HEADER_SRC="${FOLIO_HEADER:-$ROOT/core/folio.h}"

die() {
  echo "build-c: $*" >&2
  exit 1
}

[ -f "$HEADER_SRC" ] || die "core/folio.h not found at $HEADER_SRC (core agent must publish core/folio.h first)"

OS="$(uname -s)"
case "$OS" in
  Darwin)
    CORE_LIB="$ROOT/build/libfolio.dylib"
    RPATH_FLAG="-Wl,-rpath,$ROOT/build"
    ;;
  Linux)
    CORE_LIB="$ROOT/build/libfolio.so"
    RPATH_FLAG="-Wl,-rpath,$ROOT/build"
    ;;
  *)
    die "unsupported host OS: $OS"
    ;;
esac

[ -f "$CORE_LIB" ] || die "missing $CORE_LIB (run 'bash core/build.sh' first)"

mkdir -p "$OUT_DIR"

CC="${CC:-clang}"
CFLAGS=(-std=c11 -Wall -Wextra -Werror -O2 -I"$ROOT/core" -I"$ROOT/bindings/c")

"$CC" "${CFLAGS[@]}" \
  "$ROOT/bindings/c/folio_consumer.c" \
  "$ROOT/bindings/c/folio_example.c" \
  -L"$ROOT/build" -lfolio "$RPATH_FLAG" \
  -o "$OUT_DIR/folio_example"

"$CC" "${CFLAGS[@]}" \
  "$ROOT/bindings/c/folio_consumer.c" \
  "$ROOT/bindings/c/folio_test.c" \
  -L"$ROOT/build" -lfolio "$RPATH_FLAG" \
  -o "$OUT_DIR/folio_test"

echo "build-c: built $OUT_DIR/folio_example and $OUT_DIR/folio_test"
