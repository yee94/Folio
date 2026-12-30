#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

TARGET="${1:-}"
if [ -z "$TARGET" ]; then
  OS="$(uname -s)"
  ARCH="$(uname -m)"
  case "$OS-$ARCH" in
    Darwin-arm64) TARGET="macos-arm64" ;;
    Darwin-x86_64) TARGET="macos-x64" ;;
    Linux-x86_64) TARGET="linux-x64" ;;
    Linux-aarch64|Linux-arm64) TARGET="linux-arm64" ;;
    MINGW*-x86_64|MSYS*-x86_64|CYGWIN*-x86_64) TARGET="windows-x64" ;;
    *)
      echo "package-desktop: unsupported host '$OS-$ARCH', pass target explicitly (macos-arm64|macos-x64|linux-x64|linux-arm64|windows-x64|windows-arm64)" >&2
      exit 1
      ;;
  esac
fi

case "$TARGET" in
  macos-*) LIB_NAME="libfolio.dylib" ;;
  linux-*) LIB_NAME="libfolio.so" ;;
  windows-*) LIB_NAME="folio.dll" ;;
  *)
    echo "package-desktop: unknown desktop target '$TARGET'" >&2
    exit 1
    ;;
esac

OUT_BASE="${FOLIO_DESKTOP_OUT:-$ROOT/build/bindings/desktop}"
PKG_DIR="$OUT_BASE/$TARGET"
mkdir -p "$PKG_DIR/include" "$PKG_DIR/lib" "$PKG_DIR/c-wrapper"

bash "$ROOT/core/build.sh" --emit cdylib --target "$TARGET" --release --check-header -o "$PKG_DIR/lib/$LIB_NAME"

cp "$ROOT/core/folio.h" "$PKG_DIR/include/folio.h"
cp "$ROOT/bindings/c/folio_consumer.h" "$PKG_DIR/c-wrapper/folio_consumer.h"
cp "$ROOT/bindings/c/folio_consumer.c" "$PKG_DIR/c-wrapper/folio_consumer.c"

ABI_MAJOR="$(sed -n 's/^#define FOLIO_ABI_MAJOR \([0-9]*\)u.*/\1/p' "$ROOT/core/folio.h" | head -n 1)"
ABI_MINOR="$(sed -n 's/^#define FOLIO_ABI_MINOR \([0-9]*\)u.*/\1/p' "$ROOT/core/folio.h" | head -n 1)"
BLOOD_VER="$(blood --version 2>&1 | head -n 1 || echo unknown)"

cat <<EOF > "$PKG_DIR/manifest.json"
{
  "package": "folio-native",
  "target": "$TARGET",
  "library": "lib/$LIB_NAME",
  "header": "include/folio.h",
  "abiMajor": ${ABI_MAJOR:-1},
  "abiMinor": ${ABI_MINOR:-0},
  "bloodToolchain": "$BLOOD_VER"
}
EOF

(
  cd "$PKG_DIR"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "lib/$LIB_NAME" "include/folio.h" "c-wrapper/folio_consumer.h" "c-wrapper/folio_consumer.c" "manifest.json" > SHA256SUMS.txt
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "lib/$LIB_NAME" "include/folio.h" "c-wrapper/folio_consumer.h" "c-wrapper/folio_consumer.c" "manifest.json" > SHA256SUMS.txt
  fi
)

echo "package-desktop: packaged $PKG_DIR"
ls -lh "$PKG_DIR/lib/$LIB_NAME" "$PKG_DIR/manifest.json" "$PKG_DIR/SHA256SUMS.txt"
