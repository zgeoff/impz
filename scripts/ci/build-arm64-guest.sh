#!/bin/bash
# Build the arm64 guest kernel and system drive, natively on an arm64 runner:
# Image-arm64 and imp-system-arm64.squashfs, into .cache/arm64. The agent and
# busybox build inside the same stage as the drive.
#
#   scripts/ci/build-arm64-guest.sh
#
# The layers come from the GitHub Actions cache (the job exposes its runtime
# token and URL). WRITE_CACHE=true writes them back; pull requests only read
# what main wrote, so their own writes never crowd the repo's cache quota.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
out=${ARM64_OUT:-$root/.cache/arm64}
scope=system-files-arm64

mkdir -p "$out"
cache_to=()
if [ "${WRITE_CACHE:-}" = true ]; then
  cache_to=(--cache-to "type=gha,scope=$scope,mode=max")
fi

"$root/scripts/ci/retry-rate-limited.sh" docker buildx build -f "$root/host/Dockerfile" --target system-files --platform linux/arm64 \
  --output "type=local,dest=$out" \
  --cache-from "type=gha,scope=$scope" "${cache_to[@]}" "$root"
ls -l "$out"
