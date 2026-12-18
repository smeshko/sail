#!/usr/bin/env bash
# The pick stage: the oldest untriaged needs-human item, and its trail.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/pick.mjs"
