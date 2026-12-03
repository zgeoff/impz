#!/bin/bash
# Build the user disk of the arm64 smoke boot: an ext4 image holding the
# root filesystem of an arm64 base image.
#
#   scripts/ci/build-arm64-user-disk.sh IMAGE OUT [SIZE_GIB]
#
# IMAGE must be in the local docker. OUT is a sparse file of SIZE_GIB GiB
# (8 by default), so only what the image holds takes disk. It needs sudo,
# for the file ownership that the image's tar carries.
set -euo pipefail

if [ $# -lt 2 ] || [ $# -gt 3 ]; then
  echo "usage: $0 IMAGE OUT [SIZE_GIB]" >&2
  exit 2
fi
image=$1 out=$2 size_gib=${3:-8}

tree=$(mktemp -d)
container=
cleanup() {
  [ -z "$container" ] || docker rm -f "$container" > /dev/null 2>&1 || true
  sudo rm -rf "$tree"
}
trap cleanup EXIT

container=$(docker create --platform linux/arm64 "$image" true)
docker export "$container" | sudo tar -xf - -C "$tree"
rm -f "$out"
truncate -s "${size_gib}G" "$out"
sudo mkfs.ext4 -q -d "$tree" "$out"
sudo chown "$(id -u):$(id -g)" "$out"
echo "build-arm64-user-disk: $out"
