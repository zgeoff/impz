#!/usr/bin/env bash
# Build the imp guest kernel: an uncompressed vmlinux for x86_64, or an
# uncompressed arm64 Image.
#
#   kernel/build.sh              -> kernel/out/vmlinux, kernel/out/config
#   kernel/build.sh --fetch      only download, check and unpack the source
#   kernel/build.sh --in-builder build inside the kernel-builder stage itself
#
# GUEST_ARCH=arm64 builds the arm64 guest instead: kernel/out/arm64/Image and
# kernel/out/arm64/config, in a linux/arm64 container (native on an arm64
# host, emulated elsewhere). GUEST_ARCH is x86_64 by default, in a linux/amd64
# container.
#
# The build runs as the calling user in the kernel-builder stage of
# host/Dockerfile, the same pinned toolchain the host image build uses; that
# build's kernel stage runs this script too, with --fetch then --in-builder.
# Sources and the object tree stay in kernel/.build, so a rerun is incremental.
set -euo pipefail

mode=${1:-}
case "$mode" in
  '' | --fetch | --in-builder) ;;
  *)
    echo "usage: kernel/build.sh [--fetch | --in-builder]" >&2
    exit 2
    ;;
esac

here="$(cd "$(dirname "$0")" && pwd)"
# KVER and KSHA256 from the environment win over kernel/version.
env_kver=${KVER:-}
env_ksha256=${KSHA256:-}
# shellcheck source=kernel/version
source "$here/version"
KVER=${env_kver:-$KVER}
KSHA256=${env_ksha256:-$KSHA256}
JOBS="${JOBS:-$(nproc)}"
GUEST_ARCH=${GUEST_ARCH:-x86_64}
BUILDER_IMAGE="imp-kernel-builder:dev"
case "$GUEST_ARCH" in
  x86_64) platform=(--platform linux/amd64) built=vmlinux objdir=obj ;;
  arm64) platform=(--platform linux/arm64) built=arm64/Image objdir=obj-arm64 BUILDER_IMAGE="imp-kernel-builder:dev-arm64" ;;
  *)
    echo "kernel/build.sh: GUEST_ARCH is $GUEST_ARCH, want x86_64 or arm64" >&2
    exit 2
    ;;
esac

build="$here/.build"
out="$here/out"
mkdir -p "$build" "$out"

# An unpacked tree came from a checked tarball, so it needs neither again;
# the image build drops the tarball once the tree is out.
src="$build/linux-$KVER"
if [[ ! -d "$src" ]]; then
  tarball="$build/linux-$KVER.tar.xz"
  if [[ ! -f "$tarball" ]]; then
    curl -fL --retry 3 -o "$tarball.part" \
      "https://cdn.kernel.org/pub/linux/kernel/v6.x/linux-$KVER.tar.xz"
    mv "$tarball.part" "$tarball"
  fi
  echo "$KSHA256  $tarball" | sha256sum -c -
  # unpack beside the tree, so an interrupted tar never leaves a partial one
  rm -rf "$build/unpack"
  mkdir "$build/unpack"
  tar -C "$build/unpack" -xf "$tarball"
  mv "$build/unpack/linux-$KVER" "$src"
  rmdir "$build/unpack"
fi

case "$mode" in
  --fetch) exit 0 ;;
  --in-builder)
    JOBS="$JOBS" "$here/make-vmlinux.sh" "$src" "$build/$objdir" "$out" "$GUEST_ARCH"
    exit 0
    ;;
esac

docker build -q -t "$BUILDER_IMAGE" "${platform[@]}" --target kernel-builder \
  -f "$here/../host/Dockerfile" "$here/.." > /dev/null

docker run --rm "${platform[@]}" \
  --user "$(id -u):$(id -g)" \
  -v "$here:/k" \
  -e JOBS="$JOBS" \
  "$BUILDER_IMAGE" /k/make-vmlinux.sh "/k/.build/linux-$KVER" "/k/.build/$objdir" /k/out "$GUEST_ARCH"

ls -l "$out/$built"
