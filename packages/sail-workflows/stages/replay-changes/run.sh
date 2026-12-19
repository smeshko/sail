#!/bin/sh
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/changes.mjs"
