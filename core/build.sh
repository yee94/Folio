#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"

EMIT="cdylib"
TARGET=""
OUT=""
PROFILE="release"
RT_PREFIX=""
CHECK_HEADER=0

usage() {
  cat <<'EOF'
Usage: bash core/build.sh [options]

Options:
  --emit cdylib|staticlib   Artifact kind (default: cdylib)
  --target TRIPLE           Cross-compile target (e.g. ios-arm64, ios-sim-arm64, linux-x86_64, linux-arm64)
  -o, --out PATH            Output file path (default: build/libfolio.<ext>)
  --dev                     Build unoptimized dev artifact
  --release                 Build optimized release artifact (default)
  --rt-prefix NAME          Pass --rt-prefix NAME to blood build (useful for staticlib)
  --check-header            Verify Blood emitted header declares all core/folio.h exports
  -h, --help                Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --emit)
      EMIT="$2"
      shift 2
      ;;
    --target)
      TARGET="$2"
      shift 2
      ;;
    -o|--out)
      OUT="$2"
      shift 2
      ;;
    --dev)
      PROFILE="dev"
      shift
      ;;
    --release)
      PROFILE="release"
      shift
      ;;
    --rt-prefix)
      RT_PREFIX="$2"
      shift 2
      ;;
    --check-header)
      CHECK_HEADER=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

find_blood() {
  if [ -n "${BLOOD_BIN:-}" ] && [ -x "${BLOOD_BIN}" ]; then
    printf '%s\n' "${BLOOD_BIN}"
    return 0
  fi
  if command -v blood >/dev/null 2>&1; then
    command -v blood
    return 0
  fi
  if [ -x "${HOME}/.blood/bin/blood" ]; then
    printf '%s\n' "${HOME}/.blood/bin/blood"
    return 0
  fi
  if [ -x "${HOME}/.local/blood/blood" ]; then
    printf '%s\n' "${HOME}/.local/blood/blood"
    return 0
  fi
  return 1
}

BLOOD="$(find_blood)" || {
  echo "error: blood compiler not found (set BLOOD_BIN or install to ~/.blood/bin/blood)" >&2
  exit 1
}

default_out_path() {
  if [ "$EMIT" = "staticlib" ]; then
    printf '%s\n' "$ROOT_DIR/build/libfolio.a"
    return 0
  fi

  local os_hint="$TARGET"
  if [ -z "$os_hint" ]; then
    os_hint="$(uname -s)"
  fi

  case "$os_hint" in
    Darwin*|*darwin*|*macos*|*ios*)
      printf '%s\n' "$ROOT_DIR/build/libfolio.dylib"
      ;;
    Linux*|*linux*)
      printf '%s\n' "$ROOT_DIR/build/libfolio.so"
      ;;
    MINGW*|MSYS*|CYGWIN*|*windows*|*win32*)
      printf '%s\n' "$ROOT_DIR/build/folio.dll"
      ;;
    *)
      echo "error: unsupported platform '$os_hint'; pass -o PATH explicitly" >&2
      exit 1
      ;;
  esac
}

if [ -z "$OUT" ]; then
  OUT="$(default_out_path)"
else
  case "$OUT" in
    /*) ;;
    *) OUT="$ROOT_DIR/$OUT" ;;
  esac
fi

mkdir -p "$(dirname -- "$OUT")"

ARGS=(build folio_core --emit "$EMIT" -o "$OUT")
if [ "$PROFILE" = "dev" ]; then
  ARGS+=(--dev)
else
  ARGS+=(--release)
fi
if [ -n "$TARGET" ]; then
  ARGS+=(--target "$TARGET")
fi
if [ -n "$RT_PREFIX" ]; then
  ARGS+=(--rt-prefix "$RT_PREFIX")
fi

TMP_HEADER=""
if [ "$CHECK_HEADER" -eq 1 ]; then
  TMP_HEADER_DIR="$(mktemp -d "${TMPDIR:-/tmp}/folio_check_header.XXXXXX")"
  TMP_HEADER="$TMP_HEADER_DIR/folio.h"
  trap 'rm -f "$TMP_HEADER"; rmdir "$TMP_HEADER_DIR"' EXIT
  ARGS+=(--emit-header "$TMP_HEADER")
fi

cd "$ROOT_DIR"
"$BLOOD" "${ARGS[@]}"

if [ ! -s "$OUT" ]; then
  echo "error: build succeeded but output file is missing or empty: $OUT" >&2
  exit 1
fi

if [ "$CHECK_HEADER" -eq 1 ]; then
  for sym in \
    folio_abi_major \
    folio_abi_minor \
    folio_capabilities \
    folio_reduce_json \
    folio_open \
    folio_open_with_state \
    folio_submit_batch \
    folio_read_result \
    folio_commit \
    folio_abort \
    folio_read_state \
    folio_read_progress \
    folio_close \
    folio_restore_delta \
    folio_submit_delta \
    folio_read_key \
    folio_covers \
    folio_auth_sign \
    folio_auth_verify \
    folio_checkpoint_export_begin \
    folio_checkpoint_export_manifest \
    folio_checkpoint_export_part \
    folio_checkpoint_import_begin \
    folio_checkpoint_import_part \
    folio_checkpoint_import_finish \
    folio_checkpoint_close \
    folio_exchange_open \
    folio_exchange_receive \
    folio_exchange_next \
    folio_exchange_provide \
    folio_exchange_cancel \
    folio_exchange_progress \
    folio_planner_open \
    folio_planner_submit \
    folio_planner_read \
    folio_planner_close \
    folio_exchange_close
  do
    if ! grep -q " ${sym}(" "$TMP_HEADER"; then
      echo "error: expected symbol '${sym}' missing from emitted header" >&2
      exit 1
    fi
    if ! grep -q " ${sym}(" "$ROOT_DIR/core/folio.h"; then
      echo "error: expected symbol '${sym}' missing from core/folio.h" >&2
      exit 1
    fi
  done
  echo "ok: verified C ABI header symbols against core/folio.h"
fi

echo "ok: artifact ready at $OUT"
