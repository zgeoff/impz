#!/usr/bin/env bash
# Configure and build vmlinux from an unpacked kernel tree. Runs inside the
# kernel-builder stage of host/Dockerfile: kernel/build.sh runs it in a
# container for development, and the host image build runs it for a release.
#
#   make-vmlinux.sh SRC OBJ OUT [ARCH]
#
# SRC is the unpacked linux-$KVER tree, OBJ the object tree (kept between
# runs, so a rerun is incremental). ARCH is x86_64 (the default) or arm64.
#   x86_64  config-base + docker.fragment; OUT gets vmlinux and config
#   arm64   config-base-arm64 + docker.fragment; OUT gets arm64/Image, the
#           uncompressed Image that Firecracker and vz boot, and arm64/config
# The config inputs sit next to this script, and base-drops-ok lists the base
# symbols the build may lose. An arm64 build runs natively on an arm64 host: a
# cross compiler cannot link, which drops symbols that base-drops-ok does not
# list.
set -euo pipefail

src=$1
obj=$2
out=$3
arch=${4:-x86_64}
here="$(cd "$(dirname "$0")" && pwd)"
jobs=${JOBS:-$(nproc)}

case "$arch" in
  x86_64)
    base="$here/config-base"
    target=vmlinux
    built=vmlinux
    dest="$out"
    ;;
  arm64)
    base="$here/config-base-arm64"
    target=Image
    built=arch/arm64/boot/Image
    dest="$out/arm64"
    export ARCH=arm64
    ;;
  *)
    echo "make-vmlinux: unknown architecture $arch, want x86_64 or arm64" >&2
    exit 2
    ;;
esac

# Fixed build metadata: the kernel stamps these into its version banner, and
# a release must rebuild to the same bytes (scripts/release/check-reproducible.sh).
export KBUILD_BUILD_TIMESTAMP='1970-01-01 00:00:00 UTC'
export KBUILD_BUILD_USER=imp
export KBUILD_BUILD_HOST=imp
export KBUILD_BUILD_VERSION=1

mkdir -p "$obj" "$dest"
cd "$src"
# merge_config.sh -m: merge only; olddefconfig fills new symbols.
KCONFIG_CONFIG="$obj/.config" scripts/kconfig/merge_config.sh -m -O "$obj" \
  "$base" "$here/docker.fragment"
make O="$obj" olddefconfig

# Fail on symbols that olddefconfig dropped or changed (unmet dependencies or
# typos), before the long build. Both inputs count: a base symbol that a new
# kernel version drops would otherwise leave a driver out of the guest.
missing=0
# the base config may lose the symbols in base-drops-ok; a fragment never may
tolerated() {
  local symbol=${1#CONFIG_} glob
  while IFS= read -r glob; do
    [[ -z "$glob" || "$glob" == '#'* ]] && continue
    # shellcheck disable=SC2053 # the line is a glob on purpose
    [[ "$symbol" == $glob ]] && return 0
  done < "$here/base-drops-ok"
  return 1
}
# check_symbols FILE MAY_DROP: MAY_DROP is yes for the base config
check_symbols() {
  local file=$1 may_drop=$2 line
  while IFS= read -r line; do
    [[ "$line" =~ ^(CONFIG_[A-Za-z0-9_]+)=(.*)$ ]] || continue
    if grep -qx "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}" "$obj/.config"; then
      continue
    fi
    if [ "$may_drop" = yes ] && tolerated "${BASH_REMATCH[1]}"; then
      continue
    fi
    echo "make-vmlinux: ${BASH_REMATCH[1]}=${BASH_REMATCH[2]} not in final config" >&2
    missing=1
  done < "$file"
}
check_symbols "$base" yes
check_symbols "$here/docker.fragment" no
if [ "$missing" != 0 ]; then
  cp "$obj/.config" "$dest/config"
  exit 1
fi

make O="$obj" -j"$jobs" "$target"
cp "$obj/$built" "$dest/$(basename "$built")"
cp "$obj/.config" "$dest/config"
