#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
serial=${1:?Pass a booted arm64 Android emulator serial}
[[ "$serial" == emulator-* ]]
sdk=${ANDROID_HOME:-/opt/homebrew/share/android-commandlinetools}
export JAVA_HOME=${JAVA_HOME:-/opt/homebrew/opt/openjdk@21}
out="$PWD/build/android-test"
mkdir -p "$out/classes"
"$JAVA_HOME/bin/javac" --release 11 -d "$out/classes" bindings/android/jvm/dev/yee94/folio/*.java
"$sdk/build-tools/35.0.0/d8" --min-api 28 --lib "$sdk/platforms/android-35/android.jar" --output "$out" "$out"/classes/dev/yee94/folio/*.class
target="/data/local/tmp/folio-qa-$$"
device=(adb -s "$serial")
"${device[@]}" shell mkdir "$target"
trap '"${device[@]}" shell rm -r "$target"' EXIT
"${device[@]}" push "$out/classes.dex" build/bindings/android/jniLibs/arm64-v8a/libfolio{,_jni}.so "$target/"
"${device[@]}" shell "cd $target && LD_LIBRARY_PATH=$target CLASSPATH=$target/classes.dex app_process -Djava.library.path=$target /system/bin dev.yee94.folio.FolioJvmTest"
verify=build/bindings/android/aar-verify
if [[ -n ${KOTLIN_STDLIB_JAR:-} ]]; then
  "$JAVA_HOME/bin/jar" cf "$out/test.jar" -C "$verify/test-classes" .
  "$sdk/build-tools/35.0.0/d8" --min-api 28 --lib "$sdk/platforms/android-35/android.jar" --output "$out" "$verify/unpacked/classes.jar" "$out/test.jar" "$KOTLIN_STDLIB_JAR"
  "${device[@]}" push "$out/classes.dex" "$verify"/unpacked/jni/arm64-v8a/libfolio{,_jni}.so "$target/"
  "${device[@]}" shell "cd $target && LD_LIBRARY_PATH=$target CLASSPATH=$target/classes.dex app_process -Djava.library.path=$target /system/bin dev.yee94.folio.FolioKotlinTestKt"
fi
