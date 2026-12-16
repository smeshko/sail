#!/usr/bin/env bash
# The ship-criteria stage: exits 0 when the branch's diff meets the size and path criteria, 1 with each miss named. On the
# fake workspace, lib/play.sh plays its seeded report instead.
set -uo pipefail
. "$(dirname "${SAIL_CONFIG:?}")/lib/play.sh"
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/ship-criteria.mjs"
