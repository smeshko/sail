#!/usr/bin/env bash
# The record-coverage stage: writes the coverage record with the areas this run covered.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/record.mjs"
