#!/usr/bin/env bash
# The open-tickets stage: counts the bug finder's open tickets and lists every open ticket for the agents.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/open-tickets.mjs"
