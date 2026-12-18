#!/usr/bin/env bash
# The keep-work stage: pushes HEAD as $BRANCH through `sail port codehost` when it is past the base branch: origin/ and
# $INPUT_BASEBRANCH's branch, or origin/staging when it is not bound. Its last stdout line says whether it pushed. A
# failed push is reported as not pushed, so the run still ends with its own reason.
set -uo pipefail
base=staging
if [ -n "${INPUT_BASEBRANCH:-}" ]; then base=$(tr -d '[:space:]' < "$INPUT_BASEBRANCH"); fi
count=$(git rev-list --count "origin/$base..HEAD" 2>/dev/null || echo 0)
if [ "$count" -gt 0 ] && sail port codehost push "$BRANCH" >&2; then
  printf '{"pushed":true,"branch":"%s"}\n' "$BRANCH"
else
  printf '{"pushed":false,"branch":"%s"}\n' "$BRANCH"
fi
