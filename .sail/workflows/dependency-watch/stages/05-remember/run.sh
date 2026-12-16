#!/usr/bin/env bash
# The remember stage: writes the unreachable verdicts of this run.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/remember.mjs"
