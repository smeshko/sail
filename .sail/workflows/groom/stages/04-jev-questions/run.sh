#!/usr/bin/env bash
# The jev-questions stage: asks Jev whether its answer settles the questions check, and prints its JevFirst.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/jev-questions.mjs"
