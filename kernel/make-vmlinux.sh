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
# The config inputs sit next to this script. The build fails when olddefconfig
# drops or changes a setting of the base config or docker.fragment. A base
# symbol that the kernel drops for a known reason is named in base-drops-ok; a
# docker.fragment symbol may never drop. An arm64 build runs natively on an
# arm64 host: a cross compiler cannot link, which drops the symbols that depend
# on the link probe.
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

# Fail on settings that olddefconfig dropped or changed (unmet dependencies or
# typos), before the long build. Both inputs count: a base setting that a new
# kernel version drops would otherwise leave a driver out of the guest. The
# comparison is exact: a value is text, and "# CONFIG_X is not set" is a
# setting too. base-drops-ok holds the exact base symbols that may drop; the
# fragment has no such list.
declare -A drops_ok=()
if [ -f "$here/base-drops-ok" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}
    line=${line//[[:space:]]/}
    if [ -n "$line" ]; then
      drops_ok["CONFIG_$line"]=1
    fi
  done < "$here/base-drops-ok"
fi
missing=0
# check_settings FILE OVERRIDDEN_BY ALLOW: OVERRIDDEN_BY is a file whose
# settings win over FILE's, or empty. The final config then holds the winning
# value, so the check skips that symbol. ALLOW is 1 when base-drops-ok excuses
# the file's symbols, and 0 when none may drop.
check_settings() {
  local file=$1 overrides=$2 allow=$3 line symbol
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" =~ ^(CONFIG_[A-Za-z0-9_]+)=.*$ ]]; then
      symbol=${BASH_REMATCH[1]}
    elif [[ "$line" =~ ^\#\ (CONFIG_[A-Za-z0-9_]+)\ is\ not\ set$ ]]; then
      symbol=${BASH_REMATCH[1]}
    else
      continue
    fi
    if [ "$allow" = 1 ] && [ -n "${drops_ok[$symbol]:-}" ]; then
      continue
    fi
    if [ -n "$overrides" ] && grep -qE "^(# )?$symbol( is not set|=)" "$overrides"; then
      continue
    fi
    if ! grep -qxF -- "$line" "$obj/.config"; then
      echo "make-vmlinux: $line not in final config" >&2
      missing=1
    fi
  done < "$file"
}
check_settings "$base" "$here/docker.fragment" 1
check_settings "$here/docker.fragment" "" 0
if [ "$missing" != 0 ]; then
  cp "$obj/.config" "$dest/config"
  exit 1
fi

make O="$obj" -j"$jobs" "$target"
cp "$obj/$built" "$dest/$(basename "$built")"
cp "$obj/.config" "$dest/config"
