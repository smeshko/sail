#!/usr/bin/env bash
# The jev-worth stage: asks Jev whether its answers settle the worth check, and prints its JevFirst.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/jev-worth.mjs"
