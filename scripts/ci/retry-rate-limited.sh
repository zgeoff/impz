#!/bin/bash
# Run a command that pulls from a registry, such as a docker build or pull, and
# run it again when the registry refused it with HTTP 429. Docker
# Hub and mirror.gcr.io both answer a burst from a shared runner address with a
# 429 that clears in a minute or two, and one refused HEAD fails a whole build.
#
#   scripts/ci/retry-rate-limited.sh <command> [args...]
#
# Env: RETRY_ATTEMPTS (default 4) is how many times the command runs, at most.
#      RETRY_DELAY_S (default 30) is the seconds before the second run; each
#      later wait doubles it.
# Any other failure exits at once with the command's status. The command's
# stdout passes through untouched; its stderr is copied to read the 429.
set -u

attempts=${RETRY_ATTEMPTS:-4}
delay_s=${RETRY_DELAY_S:-30}
# no leading zero, which bash would read as octal, and few enough digits to stay an integer
if ! [[ $attempts =~ ^[1-9][0-9]{0,2}$ && $delay_s =~ ^(0|[1-9][0-9]{0,3})$ ]]; then
  echo "retry-rate-limited: RETRY_ATTEMPTS takes a whole number from 1 to 999 and RETRY_DELAY_S one from 0 to 9999, not '$attempts' and '$delay_s'" >&2
  exit 2
fi
log=$(mktemp) || exit 1
trap 'rm -f "$log"' EXIT

for ((attempt = 1; ; attempt++)); do
  { "$@" 2>&1 1>&3 3>&- | tee "$log" >&2; } 3>&1
  status=${PIPESTATUS[0]}
  if [ "$status" -eq 0 ]; then
    exit 0
  fi
  # Docker Hub's error code, the reason phrase, or a status line that ends its URL or label with a
  # bare 429, as BuildKit's "unexpected status from HEAD request to <url>: 429" does; a 429 run
  # into other characters could be part of a digest
  if ! grep -qiE 'toomanyrequests|too many requests|(status|code|http).*[ :]429( |$)' "$log"; then
    exit "$status"
  fi
  if [ "$attempt" -ge "$attempts" ]; then
    echo "retry-rate-limited: still rate-limited after $attempts attempts: $*" >&2
    exit "$status"
  fi
  echo "retry-rate-limited: the registry refused with 429, running again in ${delay_s}s (attempt $((attempt + 1)) of $attempts)" >&2
  if ! sleep "$delay_s"; then
    echo "retry-rate-limited: the wait before attempt $((attempt + 1)) failed, so it stops at attempt $attempt" >&2
    exit "$status"
  fi
  delay_s=$((delay_s * 2))
done
