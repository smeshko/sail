#!/usr/bin/env bash
# The check-evidence stage: drops the candidates whose cited files or lines don't exist in the workspace.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/check-evidence.mjs"
