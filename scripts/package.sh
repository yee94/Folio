#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
platform=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
name="folio-${platform}-${arch}"
case "$platform" in
  darwin) lib=build/libfolio.dylib ;;
  linux) lib=build/libfolio.so ;;
  *) echo 'unsupported package host' >&2; exit 1 ;;
esac
test -s "$lib"
mkdir -p dist
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/$name/build"
cp "$lib" "$stage/$name/build/"
cp build/folio-server build/folio-admin build/folio-file build/folio-sqlite "$stage/$name/build/"
tar -czf "dist/folio-host-${platform}-${arch}.tar.gz" -C build folio-server folio-admin -C "$PWD/server" README.md
git ls-files -z -- README.md RELEASE.md specs benchmarks package.json workspace.blood package.lock core bindings sdk cli native server integration skills deploy scripts examples | tar --null -T - -cf - | tar -xf - -C "$stage/$name"
(
  cd "$stage/$name"
  python3 scripts/test_spaces.py
  bun scripts/test-space-sdk.ts
  bun test --timeout 30000 core/ sdk/replication.test.ts
)
tar -czf "dist/$name.tar.gz" -C "$stage" "$name"
