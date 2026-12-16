#!/usr/bin/env bash
# The focus stage: prints the files this run reads, picked from the run id.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/focus.mjs"
