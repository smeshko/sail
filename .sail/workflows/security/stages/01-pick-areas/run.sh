#!/usr/bin/env bash
# The pick-areas stage: prints the cookbook's classes, the code's areas and the areas this run checks.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/pick.mjs"
