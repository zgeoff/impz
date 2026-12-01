#!/bin/bash
# Build the arm64 guest kernel and system drive, natively on an arm64 runner:
# Image-arm64 and imp-system-arm64.squashfs, into OUTDIR. The release workflow
# runs this; scripts/release/build-release-assets.sh then adds both files to dist/
# and SHA256SUMS through IMP_ARM64_ASSETS.
#
#   scripts/release/build-arm64-assets.sh OUTDIR [buildx args...]
#
# Extra args go to the `docker buildx build`, for example the --cache-from a CI
# runner needs to keep the kernel layer.
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 OUTDIR [buildx args...]" >&2
  exit 2
fi
out=$1
shift

root=$(cd "$(dirname "$0")/../.." && pwd)

mkdir -p "$out"
docker buildx build \
  -f "$root/host/Dockerfile" --target system-files --platform linux/arm64 \
  --output "type=local,dest=$out" "$@" "$root"

for asset in Image-arm64 imp-system-arm64.squashfs; do
  if [ ! -f "$out/$asset" ]; then
    echo "build-arm64-assets: the build left no $asset in $out" >&2
    exit 1
  fi
done
ls -l "$out"
