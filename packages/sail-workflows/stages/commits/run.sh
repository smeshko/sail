#!/usr/bin/env bash
# The commits stage: writes commits.txt, the commit log of base..HEAD.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/commits.mjs"
