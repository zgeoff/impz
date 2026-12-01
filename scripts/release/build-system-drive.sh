#!/bin/bash
# Build the static agent and the imp system drive (squashfs) that holds it.
#
#   scripts/release/build-system-drive.sh [GuestArch]
#
# GuestArch is x86_64 (the default) or arm64.
#   x86_64  $IMP_BUILD/imp-agent, $IMP_BUILD/imp-system.squashfs
#   arm64   $IMP_BUILD/arm64/imp-agent, $IMP_BUILD/arm64/imp-system-arm64.squashfs
#
# It builds the system-drive stage of host/Dockerfile, the same recipe as
# the release image, so the dev drive has the same bytes as the release one.
# Each architecture builds for its own platform, so an arm64 builder never
# builds the x86_64 drive natively; buildx emulates the other one, slowly.
set -euo pipefail
IMP_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
IMP_BUILD=${IMP_BUILD:-$IMP_ROOT/build}
arch=${1:-x86_64}

case "$arch" in
  x86_64)
    platform=(--platform linux/amd64)
    dest=$IMP_BUILD
    drive=imp-system.squashfs
    ;;
  arm64)
    platform=(--platform linux/arm64)
    dest=$IMP_BUILD/arm64
    drive=imp-system-arm64.squashfs
    ;;
  *)
    echo "usage: $0 [x86_64 | arm64]" >&2
    exit 2
    ;;
esac

mkdir -p "$dest"
docker buildx build -q -f "$IMP_ROOT/host/Dockerfile" "${platform[@]}" --target system-drive \
  --output "type=local,dest=$dest" "$IMP_ROOT" > /dev/null
echo "$dest/$drive"
