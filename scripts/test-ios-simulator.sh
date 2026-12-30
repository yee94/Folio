#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
sim=${1:?Pass a booted iOS simulator UUID}
out="$PWD/build/ios-test"
mkdir -p "$out"
sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
swift=(xcrun --sdk iphonesimulator swiftc -target arm64-apple-ios17.4-simulator -sdk "$sdk" -I bindings/swift/Sources/CFolio/include)
"${swift[@]}" -parse-as-library -module-name Folio -emit-module -emit-module-path "$out/Folio.swiftmodule" -emit-object bindings/swift/Sources/Folio/Folio.swift -o "$out/Folio.o"
"${swift[@]}" -parse-as-library -I "$out" bindings/swift/Tests/standalone_test.swift "$out/Folio.o" build/bindings/apple/ios-sim-arm64/libfolio.a -o "$out/folio-test"
xcrun simctl spawn "$sim" "$out/folio-test"
