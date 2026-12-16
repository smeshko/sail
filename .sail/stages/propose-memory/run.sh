#!/usr/bin/env bash
# The propose-memory stage commits a proposed memory entry on the standing memory pull request's branch and opens the pull request when none is open.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/propose.mjs"
