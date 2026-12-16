#!/usr/bin/env bash
# The hotfix-changes stage: exits 0 when the pull request meets the ship criteria's size and paths, 1 with each miss named.
# On the fake workspace, lib/play.sh plays its seeded report instead.
set -uo pipefail
. "$(dirname "${SAIL_CONFIG:?}")/lib/play.sh"
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/hotfix-changes.mjs"
