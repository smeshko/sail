#!/usr/bin/env bash
# The file-fixes stage: files a ticket per reachable fix, at most two.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/file-fixes.mjs"
