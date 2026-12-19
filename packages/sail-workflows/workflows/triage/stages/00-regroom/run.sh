#!/usr/bin/env bash
# The regroom stage: gives groom back each held ticket whose prerequisites are all done.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/regroom.mjs"
