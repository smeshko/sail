#!/usr/bin/env bash
# The audit stage. On the fake workspace there is no network and no bun.lock, so audit.mjs reads the recorded
# .sail/fake/dependency-watch/audit.json and lock.jsonc instead; everything after the read is the real code.
set -uo pipefail
. "$(dirname "${SAIL_CONFIG:?}")/lib/play.sh"
if on_fake; then export DEPENDENCY_WATCH_RECORDED="$sail_dir/fake/dependency-watch"; fi
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/audit.mjs"
