#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

echo "=== Folio Bindings Toolchain Doctor ==="
echo "Repo root: $ROOT"
echo "Host: $(uname -s) $(uname -m) ($(uname -r))"

echo ""
echo "[1] Blood Toolchain"
if command -v blood >/dev/null 2>&1; then
  echo "  blood: $(command -v blood)"
  echo "  version: $(blood --version 2>&1)"
else
  echo "  MISSING: blood (expected in \$HOME/.blood/bin/blood)"
fi

echo ""
echo "[2] Core Header & Native Artifact"
if [ -f "$ROOT/core/folio.h" ]; then
  echo "  core/folio.h: PRESENT ($(wc -l < "$ROOT/core/folio.h" | tr -d ' ') lines)"
else
  echo "  core/folio.h: ABSENT (waiting on core agent)"
fi
if [ -f "$ROOT/core/build.sh" ]; then
  echo "  core/build.sh: PRESENT"
else
  echo "  core/build.sh: ABSENT"
fi
for lib in "$ROOT/build/libfolio.dylib" "$ROOT/build/libfolio.so" "$ROOT/build/folio.dll"; do
  if [ -f "$lib" ]; then
    echo "  native lib: $lib ($(stat -f%z "$lib" 2>/dev/null || stat -c%s "$lib") bytes)"
  fi
done

echo ""
echo "[3] C / Apple / Swift / iOS"
if command -v clang >/dev/null 2>&1; then
  echo "  clang: $(clang --version | head -n 1)"
else
  echo "  MISSING: clang"
fi
if command -v swiftc >/dev/null 2>&1; then
  echo "  swiftc: $(swiftc --version 2>&1 | head -n 1)"
else
  echo "  MISSING: swiftc"
fi
if command -v xcodebuild >/dev/null 2>&1; then
  echo "  xcodebuild: $(xcodebuild -version 2>&1 | tr '\n' ' ')"
  for sdk in macosx iphoneos iphonesimulator; do
    p="$(xcrun --show-sdk-path --sdk "$sdk" 2>/dev/null || true)"
    echo "  sdk($sdk): ${p:-MISSING}"
  done
else
  echo "  xcodebuild: unavailable (non-macOS or no Xcode)"
fi

echo ""
echo "[4] Android SDK / NDK / JVM / Kotlin"
JAVA_HOME_EFF="${JAVA_HOME:-}"
if [ -z "$JAVA_HOME_EFF" ] || [ ! -x "$JAVA_HOME_EFF/bin/javac" ]; then
  for d in /opt/homebrew/opt/openjdk@21 /opt/homebrew/opt/openjdk /opt/homebrew/opt/openjdk@17; do
    if [ -x "$d/bin/javac" ]; then JAVA_HOME_EFF="$d"; break; fi
  done
fi
echo "  JAVA_HOME: ${JAVA_HOME_EFF:-MISSING}"
if [ -n "$JAVA_HOME_EFF" ] && [ -x "$JAVA_HOME_EFF/bin/java" ]; then
  echo "  java: $("$JAVA_HOME_EFF/bin/java" -version 2>&1 | head -n 1)"
  echo "  jni.h: $( [ -f "$JAVA_HOME_EFF/include/jni.h" ] && echo PRESENT || echo MISSING )"
fi

ANDROID_HOME_EFF="${ANDROID_HOME:-}"
if [ -z "$ANDROID_HOME_EFF" ] || [ ! -d "$ANDROID_HOME_EFF" ]; then
  for d in /opt/homebrew/share/android-commandlinetools "$HOME/Library/Android/sdk" "$HOME/.vein/android-sdk"; do
    if [ -d "$d" ]; then ANDROID_HOME_EFF="$d"; break; fi
  done
fi
echo "  ANDROID_HOME: ${ANDROID_HOME_EFF:-MISSING}"

ANDROID_NDK_EFF="${ANDROID_NDK_HOME:-}"
if [ -z "$ANDROID_NDK_EFF" ] || [ ! -d "$ANDROID_NDK_EFF/toolchains" ]; then
  if [ -n "$ANDROID_HOME_EFF" ] && [ -d "$ANDROID_HOME_EFF/ndk" ]; then
    ANDROID_NDK_EFF="$(ls -d "$ANDROID_HOME_EFF"/ndk/* 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
fi
echo "  ANDROID_NDK_HOME: ${ANDROID_NDK_EFF:-MISSING}"
if [ -n "$ANDROID_NDK_EFF" ]; then
  NDK_CLANG="$(find "$ANDROID_NDK_EFF/toolchains/llvm/prebuilt" -maxdepth 3 -name 'aarch64-linux-android28-clang' 2>/dev/null | head -n 1 || true)"
  echo "  NDK aarch64-linux-android28-clang: ${NDK_CLANG:-MISSING}"
fi
echo "  kotlinc: $(command -v kotlinc 2>/dev/null || echo MISSING)"
echo "  gradle: $(command -v gradle 2>/dev/null || echo MISSING)"

echo ""
echo "[5] Bun"
if command -v bun >/dev/null 2>&1; then
  echo "  bun: $(command -v bun) ($(bun --version))"
else
  echo "  MISSING: bun"
fi
