#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

OUT_DIR="${FOLIO_APPLE_OUT:-$ROOT/build/bindings/apple}"
HEADER_SRC="${FOLIO_HEADER:-$ROOT/core/folio.h}"
RT_PREFIX="${FOLIO_RT_PREFIX:-}"
BUILD_XCFRAMEWORK="${FOLIO_BUILD_XCFRAMEWORK:-1}"
VERIFY_SWIFT="${FOLIO_VERIFY_SWIFT:-1}"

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

if [ "$VERIFY_SWIFT" = "1" ]; then
  SWIFT_DIR="$ROOT/bindings/swift"
  mkdir -p "$OUT_DIR/swift-macos" "$OUT_DIR/swift-ios" "$OUT_DIR/swift-ios-sim"

  echo "build-apple: verifying SwiftPM build (macOS)..."
  swift build --package-path "$SWIFT_DIR" --build-path "$OUT_DIR/spm-build" >/dev/null

  echo "build-apple: building Swift macOS staticlib test executable..."
  xcrun --sdk macosx swiftc -parse-as-library -emit-module -emit-object \
    -module-name Folio \
    -I "$OUT_DIR/headers" \
    "$SWIFT_DIR/Sources/Folio/Folio.swift" \
    -o "$OUT_DIR/swift-macos/Folio.o" \
    -emit-module-path "$OUT_DIR/swift-macos/Folio.swiftmodule"

  xcrun --sdk macosx swiftc -parse-as-library \
    -I "$OUT_DIR/headers" -I "$OUT_DIR/swift-macos" \
    "$SWIFT_DIR/Tests/standalone_test.swift" \
    "$OUT_DIR/swift-macos/Folio.o" \
    "$OUT_DIR/macos-arm64/libfolio.a" \
    -o "$OUT_DIR/swift-macos/folio_swift_test"

  echo "build-apple: cross-compiling & statically linking Swift iOS device arm64 (iOS 17.4)..."
  xcrun --sdk iphoneos swiftc -parse-as-library -emit-module -emit-object \
    -target arm64-apple-ios17.4 \
    -module-name Folio \
    -I "$OUT_DIR/headers" \
    "$SWIFT_DIR/Sources/Folio/Folio.swift" \
    -o "$OUT_DIR/swift-ios/Folio.o" \
    -emit-module-path "$OUT_DIR/swift-ios/Folio.swiftmodule"

  xcrun --sdk iphoneos swiftc -parse-as-library \
    -target arm64-apple-ios17.4 \
    -I "$OUT_DIR/headers" -I "$OUT_DIR/swift-ios" \
    "$SWIFT_DIR/Tests/standalone_test.swift" \
    "$OUT_DIR/swift-ios/Folio.o" \
    "$OUT_DIR/ios-arm64/libfolio.a" \
    -o "$OUT_DIR/swift-ios/folio_ios_device_test"

  echo "build-apple: cross-compiling & statically linking Swift iOS simulator arm64 (iOS 17.4)..."
  xcrun --sdk iphonesimulator swiftc -parse-as-library -emit-module -emit-object \
    -target arm64-apple-ios17.4-simulator \
    -module-name Folio \
    -I "$OUT_DIR/headers" \
    "$SWIFT_DIR/Sources/Folio/Folio.swift" \
    -o "$OUT_DIR/swift-ios-sim/Folio.o" \
    -emit-module-path "$OUT_DIR/swift-ios-sim/Folio.swiftmodule"

  xcrun --sdk iphonesimulator swiftc -parse-as-library \
    -target arm64-apple-ios17.4-simulator \
    -I "$OUT_DIR/headers" -I "$OUT_DIR/swift-ios-sim" \
    "$SWIFT_DIR/Tests/standalone_test.swift" \
    "$OUT_DIR/swift-ios-sim/Folio.o" \
    "$OUT_DIR/ios-sim-arm64/libfolio.a" \
    -o "$OUT_DIR/swift-ios-sim/folio_ios_sim_test"
fi

echo "build-apple: done ($OUT_DIR)"
