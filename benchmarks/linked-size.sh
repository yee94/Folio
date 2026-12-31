#!/bin/bash
# Pass the directory containing the extracted folio-apple-arm64 release.
set -eu
root=${1:?Pass the extracted Apple SDK directory}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/main.swift" <<'SWIFT'
import Foundation
let input = FileHandle.standardInput.readDataToEndOfFile()
#if WITH_FOLIO
let replica = try FolioInstance(scope: "preferences")
defer { replica.close() }
_ = try replica.submitBatch(input)
let result = try replica.readResult()
try replica.commit()
FileHandle.standardOutput.write(result)
#else
FileHandle.standardOutput.write(input)
#endif
SWIFT

measure() {
  local sdk=$1 target=$2 slice="$root/FolioCore.xcframework/$3"
  local flags=(-target "$target" -O -whole-module-optimization -Xlinker -dead_strip)
  for variant in base linked; do
    local extra=()
    if [ "$variant" = linked ]; then
      extra=(-D WITH_FOLIO -I "$slice/Headers" "$root/bindings/swift/Sources/Folio/Folio.swift" "$slice/libfolio.a")
    fi
    xcrun --sdk "$sdk" swiftc "${flags[@]}" "$tmp/main.swift" ${extra[@]+"${extra[@]}"} -o "$tmp/$variant"
    xcrun strip -x "$tmp/$variant"
  done
  local before after
  before=$(stat -f%z "$tmp/base")
  after=$(stat -f%z "$tmp/linked")
  echo "$target: $before -> $after bytes (+$((after-before)))"
}

measure iphoneos arm64-apple-ios17.4 ios-arm64
measure macosx arm64-apple-macosx15.0 macos-arm64
printf '%s' '[{"scope":"preferences","actor":"laptop","seq":1,"deps":{},"key":"editor.theme","kind":"put","value":"dark"}]' | "$tmp/linked" | grep -q 'editor.theme'
