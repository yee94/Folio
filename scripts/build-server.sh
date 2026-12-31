#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
blood=${BLOOD_BIN:-$(command -v blood || printf '%s' "$HOME/.blood/bin/blood")}
mkdir -p build
"$blood" build fsrv.main --release -o build/folio-server
"$blood" build fadmin.main --release -o build/folio-admin
