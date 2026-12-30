#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

OUT_DIR="${FOLIO_APPLE_OUT:-$ROOT/build/bindings/apple}"
HEADER_SRC="${FOLIO_HEADER:-$ROOT/core/folio.h}"
RT_PREFIX="${FOLIO_RT_PREFIX:-}"
BUILD_XCFRAMEWORK="${FOLIO_BUILD_XCFRAMEWORK:-1}"

die() {
  echo "build-apple: $*" >&2
  exit 1
}

command -v blood >/dev/null 2>&1 || die "blood not found (expected in \$HOME/.blood/bin)"
[ "$(uname -s)" = "Darwin" ] || die "Apple builds require macOS host"
[ -d "$ROOT/core" ] || die "core/ directory not found"
[ -f "$HEADER_SRC" ] || die "core/folio.h not found at $HEADER_SRC (core agent must publish core/folio.h first)"

# Detect whether core/folio.h uses default `blood_` runtime symbols or a custom --rt-prefix.
if [ -z "$RT_PREFIX" ]; then
  if grep -q 'blood_last_trap_code' "$HEADER_SRC"; then
    RT_PREFIX="blood"
  else
    DETECTED="$(sed -n 's/.*int32_t \([A-Za-z0-9_]*\)_last_trap_code.*/\1/p' "$HEADER_SRC" | head -n 1 || true)"
    RT_PREFIX="${DETECTED:-blood}"
  fi
fi

RT_FLAGS=()
if [ "$RT_PREFIX" != "blood" ]; then
  RT_FLAGS=(--rt-prefix "$RT_PREFIX")
fi

mkdir -p "$OUT_DIR/ios-arm64" "$OUT_DIR/ios-sim-arm64" "$OUT_DIR/macos-arm64" "$OUT_DIR/headers"

echo "build-apple: building folio_core staticlibs (rt-prefix=$RT_PREFIX)..."
(
  cd "$ROOT"
  blood build folio_core --release --emit staticlib --target ios-arm64 ${RT_FLAGS[@]+"${RT_FLAGS[@]}"} \
    --emit-header "$OUT_DIR/blood_generated.h" \
    -o "$OUT_DIR/ios-arm64/libfolio.a"
  blood build folio_core --release --emit staticlib --target ios-sim-arm64 ${RT_FLAGS[@]+"${RT_FLAGS[@]}"} \
    -o "$OUT_DIR/ios-sim-arm64/libfolio.a"
  blood build folio_core --release --emit staticlib --target macos-arm64 ${RT_FLAGS[@]+"${RT_FLAGS[@]}"} \
    -o "$OUT_DIR/macos-arm64/libfolio.a"
)

# Preserve core/folio.h (contains ABI constants, error codes, and full docs).
cp "$HEADER_SRC" "$OUT_DIR/headers/folio.h"
cat <<'EOF' > "$OUT_DIR/headers/module.modulemap"
module CFolio {
    header "folio.h"
    export *
}
EOF

# Sync header into SwiftPM C target include directory.
SWIFT_INC="$ROOT/bindings/swift/Sources/CFolio/include"
mkdir -p "$SWIFT_INC"
cp "$HEADER_SRC" "$SWIFT_INC/folio.h"

if [ "$BUILD_XCFRAMEWORK" = "1" ]; then
  command -v xcodebuild >/dev/null 2>&1 || die "xcodebuild not found"
  XCFW="$OUT_DIR/FolioCore.xcframework"
  rm -rf "$XCFW"
  xcodebuild -create-xcframework \
    -library "$OUT_DIR/ios-arm64/libfolio.a" -headers "$OUT_DIR/headers" \
    -library "$OUT_DIR/ios-sim-arm64/libfolio.a" -headers "$OUT_DIR/headers" \
    -library "$OUT_DIR/macos-arm64/libfolio.a" -headers "$OUT_DIR/headers" \
    -output "$XCFW"
  echo "build-apple: created $XCFW"
fi

echo "build-apple: exported symbols in ios-arm64/libfolio.a:"
nm -gU "$OUT_DIR/ios-arm64/libfolio.a" | grep -E 'folio_|blood_' || true
