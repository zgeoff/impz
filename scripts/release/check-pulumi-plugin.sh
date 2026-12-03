#!/bin/bash
# Check the Pulumi plugin tarballs of a release, in dist/: one per os and arch, each named for the
# version, each holding the executable pulumi-resource-impz alone at its root, as a regular file with
# its execute bit and some content. The tarball for this machine's own os and arch is unpacked and
# started, and must print the port of its gRPC server.
#
#   scripts/release/check-pulumi-plugin.sh [version [dist]]
#
# The version defaults to the package's, and dist to dist/ in the repo.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
version=${1:-$(jq -r .version "$root/packages/pulumi/package.json")}
dist=${2:-$root/dist}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for target in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64; do
  tarball=$dist/pulumi-resource-impz-v$version-$target.tar.gz

  if [ ! -f "$tarball" ]; then
    echo "check-pulumi-plugin: no ${tarball##*/}" >&2
    exit 1
  fi

  listing=$(tar -tvzf "$tarball")

  # a verbose listing reads: mode owner size date time name. The mode starts with - for a regular
  # file, and a foreign archive cannot be run here, so its member must not be a link or empty.
  if [ "$(echo "$listing" | wc -l)" != 1 ] || ! echo "$listing" | awk '{ n = $NF; sub(/^\.\//, "", n) } $1 ~ /^-..x/ && $3 > 0 && n == "pulumi-resource-impz" { found = 1 } END { exit !found }'; then
    echo "check-pulumi-plugin: ${tarball##*/} holds more or less than the executable pulumi-resource-impz at its root" >&2
    exit 1
  fi
done

os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)

case "$arch" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
esac

tar -xzf "$dist/pulumi-resource-impz-v$version-$os-$arch.tar.gz" -C "$work"

# the plugin prints its port and waits for the engine, so read the first line and stop it
"$work/pulumi-resource-impz" 127.0.0.1:1 > "$work/out" &
pid=$!

for _ in $(seq 50); do
  [ -s "$work/out" ] && break
  sleep 0.2
done

kill "$pid" 2> /dev/null || true

if ! grep -Eq '^[0-9]+$' "$work/out"; then
  echo "check-pulumi-plugin: the plugin printed no port" >&2
  exit 1
fi

echo "the plugin tarballs of $version are complete, and the plugin for $os-$arch starts"
