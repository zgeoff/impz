#!/bin/bash
# Compile the impz Pulumi plugin once per os and arch, and pack each executable as
# pulumi-resource-impz-v<version>-<os>-<arch>.tar.gz in dist/, the name Pulumi looks for in the
# release that the schema's pluginDownloadURL names. The executable sits at the tarball's root and
# needs no runtime on the machine. Every target cross-compiles from any host. A target list on the
# command line narrows the set.
#
#   scripts/release/build-pulumi-plugin.sh [target...]     e.g. build-pulumi-plugin.sh linux-x64
#
# Env: IMP_DIST (default dist/ in the repo) is the output directory. It is not emptied first;
#      scripts/release/build-release-assets.sh does that.
#
# The plugin bundles the patched @pulumi/pulumi from node_modules, so run it after bun install.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
dist=${IMP_DIST:-$root/dist}
package=$root/packages/pulumi
version=$(jq -r .version "$package/package.json")

targets=("$@")
if [ ${#targets[@]} -eq 0 ]; then
  targets=(linux-x64 linux-arm64 darwin-x64 darwin-arm64)
fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

mkdir -p "$dist"
for target in "${targets[@]}"; do
  os=${target%-*}
  arch=${target#*-}

  # Pulumi names the arch as Go does, bun as the CPU does
  case "$arch" in
    x64) arch=amd64 ;;
    arm64) ;;
    *)
      echo "build-pulumi-plugin: unknown target $target" >&2
      exit 1
      ;;
  esac

  rm -rf "${stage:?}/$target"
  mkdir -p "$stage/$target"

  bun build --compile --target="bun-$target" "$package/src/main.ts" \
    --outfile "$stage/$target/pulumi-resource-impz"

  tar -czf "$dist/pulumi-resource-impz-v$version-$os-$arch.tar.gz" \
    -C "$stage/$target" pulumi-resource-impz
done
