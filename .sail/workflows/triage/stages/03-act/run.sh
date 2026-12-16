#!/usr/bin/env bash
# The act stage: comments the diagnosis, and requeues the item when code allows it.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/act.mjs"
