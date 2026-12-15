#!/usr/bin/env bash
# The prose-only stage: exits 0 when the branch changed prose alone, 1 with the paths that aren't prose. On the fake
# workspace, lib/play.sh plays its seeded report instead.
set -uo pipefail
. "$(dirname "${SAIL_CONFIG:?}")/lib/play.sh"
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/prose-only.mjs"
