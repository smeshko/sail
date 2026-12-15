#!/usr/bin/env bash
# The jev-settled stage: records what Jev would have settled in the worth and questions checks, and prints its Settled.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/jev-settled.mjs"
