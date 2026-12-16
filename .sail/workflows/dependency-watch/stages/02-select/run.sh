#!/usr/bin/env bash
# The select stage: chooses the fixes this run judges.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/select.mjs"
