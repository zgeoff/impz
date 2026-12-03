#!/bin/bash
# Build every file a release attaches into dist/: the imp CLI and the Pulumi plugin tarball for
# each platform, the guest kernel and the system drive, and SHA256SUMS over them.
# The release workflow runs this; run it locally for the same set. Nothing
# is pushed or published.
#
#   scripts/release/build-release-assets.sh [buildx args...]
#
# Extra args go to the `docker buildx build` of the kernel and the drive, for
# example the --cache-from a CI runner needs to keep the kernel layer.
#
# The kernel and the drive are x86_64 (vmlinux, imp-system.squashfs), as is the host
# image (scripts/release/build-release.sh). When IMP_ARM64_ASSETS names a folder that
# scripts/release/build-arm64-assets.ts filled, its Image-arm64 and
# imp-system-arm64.squashfs join dist/ and SHA256SUMS beside them, byte for byte.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
dist=$root/dist

rm -rf "$dist"
mkdir -p "$dist"

IMP_DIST=$dist "$root/scripts/release/build-cli.sh"

# a tag from before the provider has no plugin to build
if [ -d "$root/packages/pulumi/src" ]; then
  IMP_DIST=$dist "$root/scripts/release/build-pulumi-plugin.sh"
  "$root/scripts/release/check-pulumi-plugin.sh" "$(jq -r .version "$root/packages/pulumi/package.json")" "$dist"
fi

docker buildx build \
  -f "$root/host/Dockerfile" --target system-files --platform linux/amd64 \
  --output "type=local,dest=$dist" "$@" "$root"

if [ -n "${IMP_ARM64_ASSETS:-}" ]; then
  cp "$IMP_ARM64_ASSETS/Image-arm64" "$IMP_ARM64_ASSETS/imp-system-arm64.squashfs" "$dist/"
fi

(cd "$dist" && sha256sum -- * > SHA256SUMS)
cat "$dist/SHA256SUMS"
