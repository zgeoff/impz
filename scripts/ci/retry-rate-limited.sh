#!/bin/bash
# Run a command that pulls from a registry, such as a docker build or pull, and
# run it again when the registry refused it with 429 Too Many Requests. Docker
# Hub and mirror.gcr.io both answer a burst from a shared runner address with a
# 429 that clears in a minute or two, and one refused HEAD fails a whole build.
#
#   scripts/ci/retry-rate-limited.sh <command> [args...]
#
# Env: RETRY_ATTEMPTS (default 4) is how many times the command runs.
#      RETRY_DELAY (default 30) is the seconds before the second run; each
#      later wait doubles it.
# Any other failure exits at once with the command's status. The command's
# stdout passes through untouched; its stderr is copied to read the 429.
set -uo pipefail

attempts=${RETRY_ATTEMPTS:-4}
delay=${RETRY_DELAY:-30}
log=$(mktemp)
trap 'rm -f "$log"' EXIT

for ((attempt = 1; ; attempt++)); do
  { "$@" 2>&1 1>&3 3>&- | tee "$log" >&2; } 3>&1
  status=${PIPESTATUS[0]}
  if [ "$status" -eq 0 ]; then
    exit 0
  fi
  if ! grep -qiE '429 Too Many Requests|toomanyrequests' "$log"; then
    exit "$status"
  fi
  if [ "$attempt" -ge "$attempts" ]; then
    echo "retry-rate-limited: still rate-limited after $attempts attempts: $*" >&2
    exit "$status"
  fi
  echo "retry-rate-limited: the registry refused with 429, running again in ${delay}s (attempt $((attempt + 1)) of $attempts)" >&2
  sleep "$delay"
  delay=$((delay * 2))
done
