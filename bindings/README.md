# Folio Cross-Language Bindings & Packaging (`bindings/`)

All five host platforms (macOS, Linux, Windows, iOS, Android) embed the same Blood `folio_core` library through the versioned C ABI declared in [`core/folio.h`](../core/folio.h) (ABI v1.1, backward compatible with v1.0). No sidecar process, local RPC server, or duplicate merge engine is used. Hosts negotiate optional capability bits (`FOLIO_CAP_DELTA_TX`, `FOLIO_CAP_CHECKPOINT_STREAM`, `FOLIO_CAP_REPLICATION`) before resolving v1.1 symbols and return `FOLIO_ERR_UNSUPPORTED` when absent.

ABI 1.2 adds `planner/1` and `partRead/1`. The [JSON command contract](../CONTRACT.md#multi-source-replication-abi-12) is shared by `folio_c_planner_open/command/close`, Swift `FolioPlanner(config:)`, Kotlin `FolioPlanner(config)` and Bun `openPlanner`. Check the optional bits independently. Close each plan before unloading its library. Ship matching native libraries with statically linked wrappers and JNI.

## Directory Layout

- `bindings/c/` — C11 consumer wrapper (`folio_consumer.{h,c}`), example (`folio_example.c`), and ABI test suite (`folio_test.c`).
- `bindings/swift/` — SwiftPM package (`Package.swift`), C module map (`Sources/CFolio/`), thread-safe Swift wrapper & off-main-thread serial runner (`Sources/Folio/Folio.swift`), XCTest (`Tests/FolioTests/`), and standalone staticlib test binary (`Tests/standalone_test.swift`).
- `bindings/android/` — Thin JNI bridge (`jni/folio_jni.c`, `jni/CMakeLists.txt`), Kotlin wrapper (`kotlin/dev/yee94/folio/FolioNative.kt`, `Folio.kt`), AAR Gradle manifest (`build.gradle.kts`, `src/main/AndroidManifest.xml`, `consumer-rules.pro`), and host OpenJDK JNI test mirror (`jvm/dev/yee94/folio/`).
- `bindings/scripts/` — Toolchain check (`doctor.sh`) and platform build/packaging scripts (`build-c.sh`, `build-apple.sh`, `build-android.sh`, `package-desktop.sh`, `test-all.sh`).
- `bindings/tests/` — Bun test suite (`bindings.test.ts`, `yuri_worker.ts`) verifying Spec 004 `ABI01`–`ABI05` and cross-binding byte-for-byte parity.

All generated build outputs are written under `build/bindings/` (gitignored via `/build/`).

## Build & Verification Commands

Run from the repository root:

```bash
# 1. Inspect Blood, Xcode/Swift, JDK, Android NDK, and Bun toolchains
bash bindings/scripts/doctor.sh

# 2. Build core native library and verify core/folio.h symbols
bash core/build.sh --release --check-header

# 3. Build and run C11 consumer tests & example
bash bindings/scripts/build-c.sh
./build/bindings/c/folio_test
./build/bindings/c/folio_example

# 4. Build Apple static libraries (ios-arm64, ios-sim-arm64, macos-arm64),
#    FolioCore.xcframework, SwiftPM check, and Swift staticlib tests
bash bindings/scripts/build-apple.sh
./build/bindings/apple/swift-macos/folio_swift_test

# 5. Build Android arm64-v8a cdylib (libfolio.so + libfolio_jni.so)
#    and host OpenJDK JNI library + tests
bash bindings/scripts/build-android.sh all

# 6. Package desktop native distribution (libfolio.{dylib,so,dll} + header + SHA256SUMS)
bash bindings/scripts/package-desktop.sh

# 7. Run everything end-to-end (including ABI01-ABI05 and cross-binding parity)
bash bindings/scripts/test-all.sh
```

## Platform Notes & Known Limitations

1. **iOS Staticlib & XCFramework (`bindings/swift/`)**
   - Blood 0.0.28 supports `ios-arm64` and `ios-sim-arm64` static libraries (`--emit staticlib`); `ios-sim-x64` (Intel simulator) is not supported by Blood 0.0.28.
   - Blood 0.0.28 emits iOS object files targeting **iOS 17.4+**. Build the device and simulator libraries with `bash bindings/scripts/build-apple.sh`. Exercise Swift on a booted simulator with `bash scripts/test-ios-simulator.sh SIMULATOR_UUID`. Physical device verification is separate.
   - When integrating `FolioCore.xcframework` into an iOS app via Xcode/SwiftPM, attach `FolioCore.xcframework` as a binary target alongside `Sources/Folio/Folio.swift`.

2. **Android JNI & Kotlin (`bindings/android/`)**
   - Blood 0.0.28 supports `android-arm64` (`arm64-v8a`) via `--emit cdylib` only (`--emit staticlib` and `android-x64` are not supported by Blood 0.0.28).
   - `build-android.sh` cross-compiles both `libfolio.so` (Blood `android-arm64` cdylib) and `libfolio_jni.so` (NDK `aarch64-linux-android28-clang`) and verifies `NEEDED: [libfolio.so]` and `SONAME: [libfolio_jni.so]`.
   - Build and verify the [Kotlin AAR](android/README.md) with `bash bindings/scripts/build-aar.sh all` after building JNI. To run both the JNI probe and packaged Kotlin tests on a booted arm64 emulator, set `KOTLIN_STDLIB_JAR` to the compiler's `kotlin-stdlib` jar and run `bash scripts/test-android-emulator.sh emulator-PORT`.

3. **Linux & Windows Desktop Packaging**
   - `bindings/scripts/package-desktop.sh <target>` supports `macos-arm64`, `macos-x64`, `linux-x64`, `linux-arm64`, `windows-x64`, and `windows-arm64` when run on the respective native host or with a cross C linker configured via `BLOOD_CC`. On this macOS arm64 host, `macos-arm64` (and `macos-x64` cdylib) are directly verified; Linux/Windows runtime tests require Linux/Windows hosts or CI runners.
