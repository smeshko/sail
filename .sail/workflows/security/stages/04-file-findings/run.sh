#!/usr/bin/env bash
# The file-findings stage: files each confirmed finding as a ticket.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/file.mjs"
