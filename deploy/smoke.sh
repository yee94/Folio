#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."
if [[ ${FOLIO_SKIP_BUILD:-0} != 1 ]]; then
  docker build -f deploy/Dockerfile -t "${FOLIO_IMAGE:-folio-server:ci}" .
fi
exec python3 deploy/smoke.py
