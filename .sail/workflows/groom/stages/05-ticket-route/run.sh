#!/usr/bin/env bash
# The ticket-route stage: asks Jev the routing criteria of the ticket and prints its TicketRouted.
set -euo pipefail
exec "${SAIL_BUN:-bun}" "$(dirname "$0")/ticket-route.mjs"
