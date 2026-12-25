#!/bin/bash
# Check that the guest kernel and the system drive rebuild to the same bytes.
# A memory snapshot only restores with the kernel and drive it was taken on,
# so an upgrade whose kernel and agent did not change must keep both hashes.
# Only these two files are reproducible; the host image digest is not.
#
#   scripts/release/check-reproducible.sh [GuestArch]
#
# GuestArch is x86_64 (the default) or arm64; the arm64 check wants an arm64
# builder (the arm64 CI job runs it natively) and compares Image-arm64 and
# imp-system-arm64.squashfs. It builds the system-files stage of
# host/Dockerfile three times and compares the sha256 of the kernel and the
# system drive:
#   1. with the default builder, from scratch (--no-cache)
#   2. with a fresh builder of its own (no layer cache, no Go cache mount),
#      minutes later, with half the build jobs
#   3. with the default builder's cache, from a copy of the tree with an
#      edit under services/, which no system-files stage reads
# Two cold kernel builds: expect 5 to 20 minutes.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
arch=${1:-x86_64}
case "$arch" in
  x86_64)
    platform=(--platform linux/amd64)
    files=(vmlinux imp-system.squashfs)
    ;;
  arm64)
    platform=(--platform linux/arm64)
    files=(Image-arm64 imp-system-arm64.squashfs)
    ;;
  *)
    echo "usage: $0 [x86_64 | arm64]" >&2
    exit 2
    ;;
esac
work=$(mktemp -d)
builder=imp-reproducible-$$
trap 'docker buildx rm "$builder" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

# build NAME CONTEXT [buildx args...]
build() {
  local name=$1 context=$2
  shift 2
  echo "check-reproducible: building $name" >&2
  "$root/scripts/ci/retry-rate-limited.sh" docker buildx build -q -f "$context/host/Dockerfile" --target system-files "${platform[@]}" \
    --output "type=local,dest=$work/$name" "$@" "$context" > /dev/null
  (cd "$work/$name" && sha256sum "${files[@]}") > "$work/$name.sha256"
}

build first "$root" --no-cache

# The same BuildKit as the workflows' setup-buildx steps, from mirror.gcr.io, because
# the default moby/buildkit pull from Docker Hub hits its anonymous limit on CI runners.
buildkit=mirror.gcr.io/moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c
docker buildx create --name "$builder" --driver docker-container \
  --driver-opt "image=$buildkit" > /dev/null
jobs=$(($(nproc) / 2))
build fresh-builder "$root" --builder "$builder" --build-arg JOBS=$((jobs > 0 ? jobs : 1))

# The tree as git sees it (tracked and untracked, not ignored), with a change
# to a file the kernel and drive must not depend on.
copy="$work/tree"
mkdir "$copy"
(cd "$root" && git ls-files -z --cached --others --exclude-standard |
  tar --null -T - -cf -) | tar -xf - -C "$copy"
echo "// check-reproducible $(date +%s%N)" >> "$copy/services/daemon/src/main.ts"
build packages-changed "$copy"

status=0
for run in fresh-builder packages-changed; do
  if ! diff -u "$work/first.sha256" "$work/$run.sha256"; then
    echo "check-reproducible: the $run build differs from the first" >&2
    status=1
  fi
done
cat "$work/first.sha256"
if [ "$status" = 0 ]; then
  echo "check-reproducible: ok"
fi
exit "$status"
