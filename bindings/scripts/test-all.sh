#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

echo "=== [1/6] Toolchain Doctor ==="
bash "$ROOT/bindings/scripts/doctor.sh"

echo ""
echo "=== [2/6] Build Core Native Library (with header check) ==="
bash "$ROOT/core/build.sh" --release --check-header

echo ""
echo "=== [3/6] Build & Run C Consumer Tests ==="
bash "$ROOT/bindings/scripts/build-c.sh"
"$ROOT/build/bindings/c/folio_test"
"$ROOT/build/bindings/c/folio_example"

if [ "$(uname -s)" = "Darwin" ]; then
  echo ""
  echo "=== [4/6] Build Apple Staticlibs / XCFramework & Run Swift Tests ==="
  bash "$ROOT/bindings/scripts/build-apple.sh"
  "$ROOT/build/bindings/apple/swift-macos/folio_swift_test"
  bash "$ROOT/bindings/scripts/package-desktop.sh" macos-arm64
else
  echo ""
  echo "=== [4/6] Skipping Apple build (non-macOS host) ==="
  bash "$ROOT/bindings/scripts/package-desktop.sh"
fi

echo ""
echo "=== [5/6] Build Android arm64 JNI & Run Host JVM JNI Tests ==="
bash "$ROOT/bindings/scripts/build-android.sh" all
JAVA_HOME_EFF="${JAVA_HOME:-}"
if [ -z "$JAVA_HOME_EFF" ] || [ ! -x "$JAVA_HOME_EFF/bin/javac" ]; then
  for d in /opt/homebrew/opt/openjdk@21 /opt/homebrew/opt/openjdk /opt/homebrew/opt/openjdk@17; do
    if [ -x "$d/bin/javac" ]; then JAVA_HOME_EFF="$d"; break; fi
  done
fi
JVM_OUT="$ROOT/build/bindings/android/host-jvm"
mkdir -p "$JVM_OUT/classes"
"$JAVA_HOME_EFF/bin/javac" -encoding UTF-8 -d "$JVM_OUT/classes" \
  "$ROOT/bindings/android/jvm/dev/yee94/folio/FolioNative.java" \
  "$ROOT/bindings/android/jvm/dev/yee94/folio/FolioJvmTest.java"
"$JAVA_HOME_EFF/bin/java" -Djava.library.path="$JVM_OUT" -cp "$JVM_OUT/classes" dev.yee94.folio.FolioJvmTest

echo ""
echo "=== [6/6] Run Cross-Binding Parity & ABI01-ABI05 Bun Tests ==="
(cd "$ROOT" && bun test bindings/tests/bindings.test.ts)
