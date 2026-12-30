# Folio Android Binding & AAR (`bindings/android/`)

Packages the Kotlin wrapper (`dev.yee94.folio.*`) and prebuilt `arm64-v8a` native libraries (`libfolio.so` + `libfolio_jni.so`) into a deterministic Android Archive at `build/bindings/android/Folio.aar`.

## Layout

- `kotlin/dev/yee94/folio/FolioNative.kt` — Low-level JNI declarations (`@JvmStatic external`) and `System.loadLibrary("folio")` + `System.loadLibrary("folio_jni")` loader.
- `kotlin/dev/yee94/folio/Folio.kt` — Public Kotlin API (`FolioAbi`, `FolioInstance`, `FolioStatus`, `FolioCapabilities`, `FolioAbiInfo`, `FolioException`).
- `kotlin-test/dev/yee94/folio/FolioKotlinTest.kt` — End-to-end Kotlin verification suite executed against the `classes.jar` extracted from `Folio.aar`.
- `jni/folio_jni.c`, `jni/CMakeLists.txt` — C11 JNI bridge over `core/folio.h`.
- `src/main/AndroidManifest.xml`, `consumer-rules.pro`, `build.gradle.kts` — Android library metadata, ProGuard/R8 keep rules, and Gradle module definition.
- `jvm/dev/yee94/folio/` — Existing standalone OpenJDK JNI mirror test.

## Build & Verify `Folio.aar`

Prerequisites (already present when `build-android.sh` has been run):
- `build/bindings/android/jniLibs/arm64-v8a/{libfolio.so,libfolio_jni.so}` (`bash bindings/scripts/build-android.sh android`)
- `build/bindings/android/host-jvm/{libfolio.dylib,libfolio_jni.dylib}` for host JVM Kotlin test execution (`bash bindings/scripts/build-android.sh host-jvm`)
- OpenJDK 21 (`/opt/homebrew/opt/openjdk@21`), Android SDK (`/opt/homebrew/share/android-commandlinetools`), and cached Gradle 8.11.1 embedded Kotlin compiler jars (`~/.gradle/wrapper/dists/gradle-8.11.1-all/*/gradle-8.11.1/lib`) or `kotlinc`.

Run from the repository root:

```bash
# Build Folio.aar and run full 5-step verification
bash bindings/scripts/build-aar.sh all

# Build only (outputs build/bindings/android/Folio.aar)
bash bindings/scripts/build-aar.sh build

# Verify an existing build/bindings/android/Folio.aar
bash bindings/scripts/build-aar.sh verify
```

### What `build-aar.sh` Produces & Verifies

`build-aar.sh` compiles `bindings/android/kotlin/**/*.kt` directly with the cached Gradle embedded `K2JVMCompiler` (`-jvm-target 17`, offline, no Maven downloads) and assembles a reproducible ZIP (fixed `1980-02-01 00:00 UTC` mtime, sorted entries) containing:

- `AndroidManifest.xml` (`package="dev.yee94.folio"`, `minSdkVersion="28"`)
- `classes.jar` (`dev/yee94/folio/*.class`, `META-INF/folio.kotlin_module`, `META-INF/MANIFEST.MF`)
- `jni/arm64-v8a/libfolio.so` and `jni/arm64-v8a/libfolio_jni.so`
- `proguard.txt` (from `consumer-rules.pro`), `R.txt`, `public.txt`
- `META-INF/com/android/build/gradle/aar-metadata.properties`

`verify` checks:
1. AAR archive layout and `aapt2 link` validation of `AndroidManifest.xml`.
2. `classes.jar` contents and `javap` check of all 16 `public static final native` methods on `FolioNative`.
3. `llvm-readelf` check of `jni/arm64-v8a/{libfolio.so,libfolio_jni.so}` (AArch64 ELF64, `SONAME`, `NEEDED: [libfolio.so]`, and all 16 exported `Java_dev_yee94_folio_FolioNative_*` symbols).
4. `d8 --release --min-api 28` DEX compilation of `classes.jar` -> `classes.dex`.
5. Compilation and execution of `FolioKotlinTest.kt` against `classes.jar` extracted from `Folio.aar` using the host JVM JNI libraries.

## Consuming `Folio.aar` in an Android App

Add `Folio.aar` as a local dependency in an Android app module (`minSdk >= 28`, Kotlin `stdlib` provided by the app):

```kotlin
dependencies {
    implementation(files("libs/Folio.aar"))
}
```

Then call `FolioAbi.verify()` and `FolioInstance.open(scope)` from Kotlin.
