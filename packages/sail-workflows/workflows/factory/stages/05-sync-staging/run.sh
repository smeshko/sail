#!/usr/bin/env bash
# The sync-staging stage: merges a moved base branch (origin/staging, or origin/ and the bound $INPUT_BASEBRANCH) into
# the workspace's branch. Exits 0 with what it did, conflicts included.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/sync.mjs"
