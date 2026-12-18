#!/usr/bin/env bash
# The proving-test stage: exits 0 when a changed test fails without the fix, 1 when it doesn't. On the fake workspace,
# lib/play.sh plays its seeded report instead.
set -uo pipefail
. "${SAIL_PACKAGE:?}/lib/play.sh"
exec "${SAIL_BUN:-bun}" "${SAIL_PACKAGE:?}/lib/proving-test.mjs"
