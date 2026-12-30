#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

OUT_DIR="${FOLIO_ANDROID_OUT:-$ROOT/build/bindings/android}"
HEADER_SRC="${FOLIO_HEADER:-$ROOT/core/folio.h}"
API_LEVEL="${FOLIO_ANDROID_API:-28}"
MODE="${1:-all}" # android | host-jvm | all

die() {
  echo "build-android: $*" >&2
  exit 1
}

detect_env() {
  if [ -z "${JAVA_HOME:-}" ] || [ ! -x "${JAVA_HOME}/bin/javac" ]; then
    for d in /opt/homebrew/opt/openjdk@21 /opt/homebrew/opt/openjdk /opt/homebrew/opt/openjdk@17; do
      if [ -x "$d/bin/javac" ]; then JAVA_HOME="$d"; break; fi
    done
  fi
  export JAVA_HOME="${JAVA_HOME:-}"

  if [ -z "${ANDROID_HOME:-}" ] || [ ! -d "${ANDROID_HOME}" ]; then
    for d in /opt/homebrew/share/android-commandlinetools "$HOME/Library/Android/sdk" "$HOME/.vein/android-sdk"; do
      if [ -d "$d" ]; then ANDROID_HOME="$d"; break; fi
    done
  fi
  export ANDROID_HOME="${ANDROID_HOME:-}"

  if [ -z "${ANDROID_NDK_HOME:-}" ] || [ ! -d "${ANDROID_NDK_HOME}/toolchains" ]; then
    if [ -n "$ANDROID_HOME" ] && [ -d "$ANDROID_HOME/ndk" ]; then
      ANDROID_NDK_HOME="$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -n 1 || true)"
    fi
  fi
  export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-}"
}

detect_env
[ -d "$ROOT/core" ] || die "core/ directory not found"
[ -f "$HEADER_SRC" ] || die "core/folio.h not found at $HEADER_SRC (core agent must publish core/folio.h first)"

JNI_SRC="$ROOT/bindings/android/jni/folio_jni.c"
[ -f "$JNI_SRC" ] || die "missing $JNI_SRC"

build_android_arm64() {
  command -v blood >/dev/null 2>&1 || die "blood not found"
  [ -n "$ANDROID_NDK_HOME" ] || die "ANDROID_NDK_HOME not found"
  LLVM_BIN="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -maxdepth 2 -name bin -type d | head -n 1)"
  [ -x "$LLVM_BIN/clang" ] || die "NDK clang not found under $ANDROID_NDK_HOME"
  TARGET_CC="$LLVM_BIN/aarch64-linux-android${API_LEVEL}-clang"
  [ -x "$TARGET_CC" ] || die "NDK target compiler not found: $TARGET_CC"

  ABI_DIR="$OUT_DIR/jniLibs/arm64-v8a"
  mkdir -p "$ABI_DIR"

  echo "build-android: building folio_core for android-arm64 (API $API_LEVEL)..."
  # Important: output filename must be libfolio.so so SONAME is libfolio.so
  (
    cd "$ROOT"
    BLOOD_CC="$LLVM_BIN/clang" \
      blood build folio_core --release --emit cdylib --target android-arm64 \
      -o "$ABI_DIR/libfolio.so"
  )

  echo "build-android: compiling libfolio_jni.so for arm64-v8a..."
  "$TARGET_CC" -shared -fPIC -O2 \
    -I"$ROOT/core" \
    "$JNI_SRC" \
    -L"$ABI_DIR" -lfolio \
    -Wl,-soname,libfolio_jni.so \
    -Wl,--no-undefined \
    -o "$ABI_DIR/libfolio_jni.so"

  echo "build-android: packaged Android arm64-v8a libraries:"
  ls -lh "$ABI_DIR/libfolio.so" "$ABI_DIR/libfolio_jni.so"
  if [ -x "$LLVM_BIN/llvm-readelf" ]; then
    "$LLVM_BIN/llvm-readelf" -d "$ABI_DIR/libfolio_jni.so" | grep -E 'NEEDED|SONAME' || true
  fi
}

build_host_jvm() {
  [ -n "$JAVA_HOME" ] && [ -f "$JAVA_HOME/include/jni.h" ] || die "JDK with jni.h not found (set JAVA_HOME)"
  HOST_OUT="$OUT_DIR/host-jvm"
  mkdir -p "$HOST_OUT"

  OS="$(uname -s)"
  if [ "$OS" = "Darwin" ]; then
    JNI_MD="$JAVA_HOME/include/darwin"
    CORE_LIB="$ROOT/build/libfolio.dylib"
    [ -f "$CORE_LIB" ] || die "missing $CORE_LIB (run 'bash core/build.sh' first)"
    cp "$CORE_LIB" "$HOST_OUT/libfolio.dylib"
    clang -shared -fPIC -O2 \
      -I"$ROOT/core" -I"$JAVA_HOME/include" -I"$JNI_MD" \
      "$JNI_SRC" \
      -L"$HOST_OUT" -lfolio \
      -Wl,-rpath,@loader_path \
      -o "$HOST_OUT/libfolio_jni.dylib"
    echo "build-android: built host JVM JNI library at $HOST_OUT/libfolio_jni.dylib"
  elif [ "$OS" = "Linux" ]; then
    JNI_MD="$JAVA_HOME/include/linux"
    CORE_LIB="$ROOT/build/libfolio.so"
    [ -f "$CORE_LIB" ] || die "missing $CORE_LIB (run 'bash core/build.sh' first)"
    cp "$CORE_LIB" "$HOST_OUT/libfolio.so"
    clang -shared -fPIC -O2 \
      -I"$ROOT/core" -I"$JAVA_HOME/include" -I"$JNI_MD" \
      "$JNI_SRC" \
      -L"$HOST_OUT" -lfolio \
      -Wl,-rpath,'$ORIGIN' \
      -o "$HOST_OUT/libfolio_jni.so"
    echo "build-android: built host JVM JNI library at $HOST_OUT/libfolio_jni.so"
  else
    die "unsupported host OS for host-jvm JNI build: $OS"
  fi
}

case "$MODE" in
  android) build_android_arm64 ;;
  host-jvm) build_host_jvm ;;
  all)
    build_android_arm64
    build_host_jvm
    ;;
  *)
    die "unknown mode: $MODE (use: android | host-jvm | all)"
    ;;
esac
