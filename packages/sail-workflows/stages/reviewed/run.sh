#!/usr/bin/env bash
# The reviewed stage: comments that the review is done and a person merges, swaps the designation label for the reviewed one.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/reviewed.mjs"
