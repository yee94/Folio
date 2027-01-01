#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ANDROID_DIR="$ROOT/bindings/android"
OUT_DIR="${FOLIO_ANDROID_OUT:-$ROOT/build/bindings/android}"
JNI_LIBS_DIR="${FOLIO_ANDROID_JNILIBS:-$OUT_DIR/jniLibs}"
AAR_OUT="${FOLIO_AAR_OUT:-$OUT_DIR/Folio.aar}"
PACKAGE_NAME="${FOLIO_ANDROID_NAMESPACE:-dev.yee94.folio}"
MIN_SDK="${FOLIO_ANDROID_MIN_SDK:-28}"
JVM_TARGET="${FOLIO_KOTLIN_JVM_TARGET:-17}"
MODE="${1:-all}" # build | verify | all

die() {
  echo "build-aar: $*" >&2
  exit 1
}

detect_env() {
  # 1. JDK
  if [ -z "${JAVA_HOME:-}" ] || [ ! -x "${JAVA_HOME}/bin/java" ]; then
    for d in \
      /opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home \
      /opt/homebrew/opt/openjdk@21 \
      /opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home \
      /opt/homebrew/opt/openjdk \
      /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
      /opt/homebrew/opt/openjdk@17; do
      if [ -x "$d/bin/java" ]; then JAVA_HOME="$d"; break; fi
    done
  fi
  [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ] || die "JDK not found (set JAVA_HOME)"
  export JAVA_HOME

  # 2. Android SDK
  if [ -z "${ANDROID_HOME:-}" ] || [ ! -d "${ANDROID_HOME}" ]; then
    for d in \
      /opt/homebrew/share/android-commandlinetools \
      "$HOME/Library/Android/sdk" \
      "$HOME/.vein/android-sdk"; do
      if [ -d "$d" ]; then ANDROID_HOME="$d"; break; fi
    done
  fi
  [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME" ] || die "Android SDK not found (set ANDROID_HOME)"
  export ANDROID_HOME

  ANDROID_JAR=""
  if [ -f "$ANDROID_HOME/platforms/android-35/android.jar" ]; then
    ANDROID_JAR="$ANDROID_HOME/platforms/android-35/android.jar"
  else
    ANDROID_JAR="$(ls -d "$ANDROID_HOME"/platforms/android-*/android.jar 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
  [ -n "$ANDROID_JAR" ] && [ -f "$ANDROID_JAR" ] || die "android.jar not found under $ANDROID_HOME/platforms"

  BUILD_TOOLS_DIR=""
  if [ -d "$ANDROID_HOME/build-tools" ]; then
    BUILD_TOOLS_DIR="$(ls -d "$ANDROID_HOME"/build-tools/* 2>/dev/null | sort -V | tail -n 1 || true)"
  fi

  # 3. Cached Gradle embedded Kotlin compiler jars (offline, deterministic)
  GRADLE_LIB_DIR="${FOLIO_KOTLIN_LIB_DIR:-}"
  if [ -z "$GRADLE_LIB_DIR" ] && [ -n "${FOLIO_GRADLE_HOME:-}" ] && [ -d "$FOLIO_GRADLE_HOME/lib" ]; then
    GRADLE_LIB_DIR="$FOLIO_GRADLE_HOME/lib"
  fi
  if [ -z "$GRADLE_LIB_DIR" ]; then
    for cand in \
      "$HOME"/.gradle/wrapper/dists/gradle-8.11.1-all/*/gradle-8.11.1/lib \
      "$HOME"/.gradle/wrapper/dists/gradle-*/*/gradle-*/lib; do
      if [ -d "$cand" ] && ls "$cand"/kotlin-compiler-embeddable-*.jar >/dev/null 2>&1; then
        GRADLE_LIB_DIR="$cand"
        break
      fi
    done
  fi

  KOTLIN_MODE=""
  KOTLIN_STDLIB_JAR=""
  if [ -n "$GRADLE_LIB_DIR" ] && ls "$GRADLE_LIB_DIR"/kotlin-compiler-embeddable-*.jar >/dev/null 2>&1; then
    KOTLIN_MODE="gradle-embeddable"
    KOTLIN_STDLIB_JAR="$(ls "$GRADLE_LIB_DIR"/kotlin-stdlib-*.jar 2>/dev/null | sort -V | tail -n 1 || true)"
    [ -n "$KOTLIN_STDLIB_JAR" ] && [ -f "$KOTLIN_STDLIB_JAR" ] || die "kotlin-stdlib jar not found in $GRADLE_LIB_DIR"
  elif command -v kotlinc >/dev/null 2>&1; then
    KOTLIN_MODE="kotlinc"
    KOTLIN_HOME="$(cd "$(dirname "$(command -v kotlinc)")/.." && pwd)"
    KOTLIN_STDLIB_JAR="$KOTLIN_HOME/lib/kotlin-stdlib.jar"
    [ -f "$KOTLIN_STDLIB_JAR" ] || die "kotlin-stdlib.jar not found at $KOTLIN_STDLIB_JAR"
  else
    die "Kotlin compiler not found (expected cached Gradle 8.11.1 embedded Kotlin jars or kotlinc on PATH)"
  fi

  # Optional NDK llvm-readelf for ELF inspection during verify (note: llvm-readelf is a symlink to llvm-readobj)
  LLVM_READELF=""
  if [ -n "${ANDROID_NDK_HOME:-}" ] && [ -d "$ANDROID_NDK_HOME/toolchains" ]; then
    LLVM_READELF="$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -maxdepth 3 -name llvm-readelf 2>/dev/null | head -n 1 || true)"
  elif [ -d "$ANDROID_HOME/ndk" ]; then
    local latest_ndk
    latest_ndk="$(ls -d "$ANDROID_HOME"/ndk/* 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$latest_ndk" ]; then
      LLVM_READELF="$(find "$latest_ndk/toolchains/llvm/prebuilt" -maxdepth 3 -name llvm-readelf 2>/dev/null | head -n 1 || true)"
    fi
  fi
}

run_kotlinc() {
  local classpath="$1"
  local out_dir="$2"
  local module_name="$3"
  shift 3
  if [ "$KOTLIN_MODE" = "gradle-embeddable" ]; then
    "$JAVA_HOME/bin/java" -cp "$GRADLE_LIB_DIR/*" \
      org.jetbrains.kotlin.cli.jvm.K2JVMCompiler \
      -no-stdlib \
      -jvm-target "$JVM_TARGET" \
      -module-name "$module_name" \
      -classpath "$classpath" \
      -d "$out_dir" \
      "$@"
  else
    kotlinc \
      -no-stdlib \
      -jvm-target "$JVM_TARGET" \
      -module-name "$module_name" \
      -classpath "$classpath" \
      -d "$out_dir" \
      "$@"
  fi
}

# Create a deterministic zip archive (fixed DOS/AGP epoch mtime, sorted entries, no extra attrs).
make_deterministic_zip() {
  local src_dir="$1"
  local out_zip="$2"
  rm -f "$out_zip"
  # Standard AGP reproducible timestamp: 1980-02-01 00:00 UTC
  TZ=UTC find "$src_dir" -exec touch -t 198002010000 {} +
  (
    cd "$src_dir"
    LC_ALL=C find . -mindepth 1 -type f | sed 's|^\./||' | LC_ALL=C sort | zip -X -q -@ "$out_zip"
  )
}

build_aar() {
  [ -d "$ANDROID_DIR/kotlin" ] || die "missing Kotlin sources at $ANDROID_DIR/kotlin"
  [ -f "$ANDROID_DIR/consumer-rules.pro" ] || die "missing $ANDROID_DIR/consumer-rules.pro"
  [ -f "$JNI_LIBS_DIR/arm64-v8a/libfolio.so" ] || die "missing $JNI_LIBS_DIR/arm64-v8a/libfolio.so (run 'bash bindings/scripts/build-android.sh android' first)"
  [ -f "$JNI_LIBS_DIR/arm64-v8a/libfolio_jni.so" ] || die "missing $JNI_LIBS_DIR/arm64-v8a/libfolio_jni.so (run 'bash bindings/scripts/build-android.sh android' first)"

  local kt_files=()
  while IFS= read -r f; do
    kt_files+=("$f")
  done < <(LC_ALL=C find "$ANDROID_DIR/kotlin" -type f -name '*.kt' | LC_ALL=C sort)
  [ "${#kt_files[@]}" -gt 0 ] || die "no .kt files found under $ANDROID_DIR/kotlin"

  local stage_dir="$OUT_DIR/aar-staging"
  local classes_stage="$stage_dir/classes"
  local aar_stage="$stage_dir/aar"
  rm -rf "$stage_dir"
  mkdir -p "$classes_stage/META-INF" "$aar_stage/META-INF/com/android/build/gradle" "$aar_stage/jni"

  echo "build-aar: compiling ${#kt_files[@]} Kotlin source files (mode=$KOTLIN_MODE, jvmTarget=$JVM_TARGET)..."
  run_kotlinc "$KOTLIN_STDLIB_JAR:$ANDROID_JAR" "$classes_stage" "folio" "${kt_files[@]}"

  cat <<'EOF' > "$classes_stage/META-INF/MANIFEST.MF"
Manifest-Version: 1.0
Created-By: Folio build-aar.sh
EOF

  make_deterministic_zip "$classes_stage" "$aar_stage/classes.jar"

  # Merged AAR AndroidManifest.xml (keeps src/main/AndroidManifest.xml AGP-8 compatible without package=)
  cat <<EOF > "$aar_stage/AndroidManifest.xml"
<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="$PACKAGE_NAME" >

    <uses-sdk android:minSdkVersion="$MIN_SDK" />

</manifest>
EOF

  cp "$ANDROID_DIR/consumer-rules.pro" "$aar_stage/proguard.txt"
  : > "$aar_stage/R.txt"
  : > "$aar_stage/public.txt"

  cat <<EOF > "$aar_stage/META-INF/com/android/build/gradle/aar-metadata.properties"
aarFormatVersion=1.0
aarMetadataVersion=1.0
minCompileSdk=$MIN_SDK
minCompileSdkExtension=0
minAndroidGradlePluginVersion=1.0.0
EOF

  # Copy all available ABI subdirectories from jniLibs into AAR jni/
  local abi_count=0
  for abi_path in "$JNI_LIBS_DIR"/*; do
    [ -d "$abi_path" ] || continue
    local abi
    abi="$(basename "$abi_path")"
    mkdir -p "$aar_stage/jni/$abi"
    cp "$abi_path"/*.so "$aar_stage/jni/$abi/"
    abi_count=$((abi_count + 1))
  done
  [ "$abi_count" -gt 0 ] || die "no ABI directories found under $JNI_LIBS_DIR"

  mkdir -p "$(dirname "$AAR_OUT")"
  make_deterministic_zip "$aar_stage" "$AAR_OUT"

  local sha="unknown"
  if command -v shasum >/dev/null 2>&1; then
    sha="$(shasum -a 256 "$AAR_OUT" | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    sha="$(sha256sum "$AAR_OUT" | awk '{print $1}')"
  fi

  echo "build-aar: packaged $AAR_OUT (sha256=$sha)"
  ls -lh "$AAR_OUT"
}

verify_aar() {
  [ -f "$AAR_OUT" ] || die "AAR not found at $AAR_OUT (run 'bash bindings/scripts/build-aar.sh build' first)"

  local verify_dir="$OUT_DIR/aar-verify"
  rm -rf "$verify_dir"
  mkdir -p "$verify_dir/unpacked" "$verify_dir/dex" "$verify_dir/test-classes"

  echo "build-aar: [verify 1/5] checking AAR archive layout..."
  unzip -q "$AAR_OUT" -d "$verify_dir/unpacked"
  local required_entries=(
    "AndroidManifest.xml"
    "classes.jar"
    "proguard.txt"
    "R.txt"
    "META-INF/com/android/build/gradle/aar-metadata.properties"
    "jni/arm64-v8a/libfolio.so"
    "jni/arm64-v8a/libfolio_jni.so"
  )
  for entry in "${required_entries[@]}"; do
    [ -f "$verify_dir/unpacked/$entry" ] || die "AAR missing required entry: $entry"
  done
  grep -q "package=\"$PACKAGE_NAME\"" "$verify_dir/unpacked/AndroidManifest.xml" || die "AndroidManifest.xml missing package=$PACKAGE_NAME"
  grep -q "android:minSdkVersion=\"$MIN_SDK\"" "$verify_dir/unpacked/AndroidManifest.xml" || die "AndroidManifest.xml missing minSdkVersion=$MIN_SDK"

  if [ -n "$BUILD_TOOLS_DIR" ] && [ -x "$BUILD_TOOLS_DIR/aapt2" ]; then
    "$BUILD_TOOLS_DIR/aapt2" link \
      -I "$ANDROID_JAR" \
      --manifest "$verify_dir/unpacked/AndroidManifest.xml" \
      -o "$verify_dir/manifest-check.apk"
    echo "  [PASS] aapt2 validated AndroidManifest.xml"
  fi

  echo "build-aar: [verify 2/5] checking Kotlin classes & JNI signatures in classes.jar..."
  local jar_listing
  jar_listing="$("$JAVA_HOME/bin/jar" tf "$verify_dir/unpacked/classes.jar")"
  for cls in \
    "dev/yee94/folio/FolioNative.class" \
    "dev/yee94/folio/FolioAbi.class" \
    "dev/yee94/folio/FolioAbiInfo.class" \
    "dev/yee94/folio/FolioInstance.class" \
    "dev/yee94/folio/FolioPlanner.class" \
    "dev/yee94/folio/FolioStatus.class" \
    "dev/yee94/folio/FolioCapabilities.class" \
    "dev/yee94/folio/FolioException.class" \
    "META-INF/folio.kotlin_module"; do
    grep -Fxq "$cls" <<< "$jar_listing" || die "classes.jar missing $cls"
  done

  local javap_out
  javap_out="$("$JAVA_HOME/bin/javap" -p -cp "$verify_dir/unpacked/classes.jar:$KOTLIN_STDLIB_JAR" dev.yee94.folio.FolioNative)"
  local native_count
  native_count="$(grep -c 'public static final native ' <<< "$javap_out" || true)"
  [ "$native_count" -eq 22 ] || die "expected 22 native JNI methods on FolioNative, found $native_count"
  echo "  [PASS] classes.jar contains all Kotlin wrapper classes + $native_count static native JNI methods"

  echo "build-aar: [verify 3/5] checking embedded arm64-v8a native libraries..."
  if [ -n "$LLVM_READELF" ] && [ -x "$LLVM_READELF" ]; then
    local core_h jni_h core_d jni_d jni_dynsyms jni_syms
    core_h="$("$LLVM_READELF" -h "$verify_dir/unpacked/jni/arm64-v8a/libfolio.so")"
    jni_h="$("$LLVM_READELF" -h "$verify_dir/unpacked/jni/arm64-v8a/libfolio_jni.so")"
    core_d="$("$LLVM_READELF" -d "$verify_dir/unpacked/jni/arm64-v8a/libfolio.so")"
    jni_d="$("$LLVM_READELF" -d "$verify_dir/unpacked/jni/arm64-v8a/libfolio_jni.so")"
    jni_dynsyms="$("$LLVM_READELF" --dyn-syms "$verify_dir/unpacked/jni/arm64-v8a/libfolio_jni.so")"

    grep -q 'AArch64' <<< "$core_h" || die "libfolio.so is not AArch64 ELF"
    grep -q 'AArch64' <<< "$jni_h" || die "libfolio_jni.so is not AArch64 ELF"
    grep -q 'SONAME.*\[libfolio.so\]' <<< "$core_d" || die "libfolio.so SONAME mismatch"
    grep -q 'SONAME.*\[libfolio_jni.so\]' <<< "$jni_d" || die "libfolio_jni.so SONAME mismatch"
    grep -q 'NEEDED.*\[libfolio.so\]' <<< "$jni_d" || die "libfolio_jni.so missing NEEDED libfolio.so"
    jni_syms="$(grep -c 'Java_dev_yee94_folio_FolioNative_' <<< "$jni_dynsyms" || true)"
    [ "$jni_syms" -eq "$native_count" ] || die "expected $native_count exported JNI symbols in libfolio_jni.so, found $jni_syms"
    local method
    while read -r method; do
      grep -Eq "Java_dev_yee94_folio_FolioNative_${method}$" <<< "$jni_dynsyms" || die "missing JNI export for $method"
    done < <(sed -nE 's/.*public static final native [^ ]+ ([A-Za-z0-9]+)\(.*/\1/p' <<< "$javap_out")
    echo "  [PASS] arm64-v8a ELF64, SONAME/NEEDED, and $jni_syms JNI exports verified"
  else
    file "$verify_dir/unpacked/jni/arm64-v8a/libfolio.so" "$verify_dir/unpacked/jni/arm64-v8a/libfolio_jni.so"
  fi

  echo "build-aar: [verify 4/5] compiling classes.jar to Android DEX (d8 --min-api $MIN_SDK)..."
  if [ -n "$BUILD_TOOLS_DIR" ] && [ -x "$BUILD_TOOLS_DIR/d8" ]; then
    "$BUILD_TOOLS_DIR/d8" --release --min-api "$MIN_SDK" \
      --lib "$ANDROID_JAR" \
      --classpath "$KOTLIN_STDLIB_JAR" \
      --output "$verify_dir/dex" \
      "$verify_dir/unpacked/classes.jar"
    [ -f "$verify_dir/dex/classes.dex" ] || die "d8 did not produce classes.dex"
    echo "  [PASS] d8 produced classes.dex ($(wc -c < "$verify_dir/dex/classes.dex" | tr -d ' ') bytes)"
  else
    die "d8 not found under $ANDROID_HOME/build-tools"
  fi

  echo "build-aar: [verify 5/5] running Kotlin wrapper test against classes.jar from Folio.aar..."
  local test_src="$ANDROID_DIR/kotlin-test/dev/yee94/folio/FolioKotlinTest.kt"
  [ -f "$test_src" ] || die "missing Kotlin verification test: $test_src"
  local host_jvm_dir="$OUT_DIR/host-jvm"
  if [ ! -f "$host_jvm_dir/libfolio_jni.dylib" ] && [ ! -f "$host_jvm_dir/libfolio_jni.so" ]; then
    die "host-jvm JNI library not found in $host_jvm_dir (run 'bash bindings/scripts/build-android.sh host-jvm' first)"
  fi

  run_kotlinc "$verify_dir/unpacked/classes.jar:$KOTLIN_STDLIB_JAR" "$verify_dir/test-classes" "folio-test" "$test_src"
  "$JAVA_HOME/bin/java" \
    -Djava.library.path="$host_jvm_dir" \
    -cp "$verify_dir/test-classes:$verify_dir/unpacked/classes.jar:$KOTLIN_STDLIB_JAR" \
    dev.yee94.folio.FolioKotlinTestKt
}

detect_env

case "$MODE" in
  build) build_aar ;;
  verify) verify_aar ;;
  all)
    build_aar
    verify_aar
    ;;
  *)
    die "unknown mode: $MODE (use: build | verify | all)"
    ;;
esac
