#!/usr/bin/env bash
# The asks stage: reads the pull request's comments, review comments and reviews, and prints the asks made since sail last answered.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/asks.mjs"
