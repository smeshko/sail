#!/usr/bin/env bash
# The reply stage: comments how each ask ended and swaps the respond label for reviewed, or for needs-human with something open.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/reply.mjs"
