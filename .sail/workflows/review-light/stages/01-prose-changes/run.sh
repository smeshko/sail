#!/usr/bin/env bash
# The prose-changes stage: exits 0 when the pull request changes prose alone, 1 with the paths that aren't prose. On the
# fake workspace, lib/play.sh plays its seeded report instead.
set -uo pipefail
. "$(dirname "${SAIL_CONFIG:?}")/lib/play.sh"
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/prose-changes.mjs"
