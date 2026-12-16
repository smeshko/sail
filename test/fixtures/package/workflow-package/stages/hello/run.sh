#!/usr/bin/env bash
set -euo pipefail
message="$(cat "$(dirname "$0")/message.txt")"
printf '{"text":"%s"}\n' "$message"
