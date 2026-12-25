#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
node "$ROOT_DIR/scripts/run-strip-types.mjs" "$ROOT_DIR/scripts/document-evidence-backfill-live-db.ts" "$@"
