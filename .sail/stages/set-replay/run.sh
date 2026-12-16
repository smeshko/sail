#!/usr/bin/env bash
# The set-replay stage: scores the replay set under the run's own definition and under it with the changed review files laid
# over it. Always exits 0 with a Replayed value; a seeded fake plays .sail/fake/scripts/set-replay.json instead.
set -uo pipefail
. "$(dirname "${SAIL_CONFIG:?}")/lib/play.sh"
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/replay.mjs"
