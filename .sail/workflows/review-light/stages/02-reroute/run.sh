#!/usr/bin/env bash
# The reroute stage: comments why the pull request goes to the full review, swaps one review label for the other.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/reroute.mjs"
