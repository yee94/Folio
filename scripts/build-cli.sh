#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
blood=${BLOOD_BIN:-$(command -v blood || printf '%s' "$HOME/.blood/bin/blood")}
mkdir -p build
build_cli() {
  "$blood" build "${1}_cli.main" --release -o "build/folio-$1"
}
case ${1:-both} in
  file|markdown|sqlite) build_cli "$1" ;;
  both) build_cli file; build_cli markdown; build_cli sqlite ;;
  *) echo 'usage: bash scripts/build-cli.sh [file|sqlite|markdown]' >&2; exit 2 ;;
esac
