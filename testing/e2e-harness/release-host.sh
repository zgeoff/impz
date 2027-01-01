#!/bin/bash
# What the rehearsals share: each fills a host on the release, then starts the candidate on it.
# They source this file, and run on a disposable GitHub runner alone.

version=9.0.0-rc.16

# the folder of the run, which each rehearsal makes and removes
root=

# With IMP_STORAGE_BACKEND=zfs, each host keeps its data in the dataset that make_storage gives it.
# Without it, each host gets an XFS filesystem of its own.
storage=${IMP_STORAGE_BACKEND:-xfs}
declare -A datasets=()

require_runner() {
  [ "$GITHUB_EVENT_NAME" = workflow_dispatch ]
  [ "$RUNNER_ENVIRONMENT" = github-hosted ]
  [ "$GITHUB_REPOSITORY" = zgeoff/impz ]
  [ "$(git rev-parse HEAD)" = "$GITHUB_SHA" ]
  scripts/ci/check-kvm.sh
}

# Sets $release and $candidate to the IDs of the two host images.
pull_images() {
  local published=ghcr.io/zgeoff/imp-host:$version binary
  docker pull "$published"
  release=$(docker image inspect -f '{{.Id}}' "$published")
  candidate=$(docker image inspect -f '{{.Id}}' "imp-upgrade:$GITHUB_SHA")
  [ "$release" != "$candidate" ]
  echo "Release $release, candidate $candidate"
  for binary in impd impz; do
    [ "$(docker run --rm "$release" "$binary" --version)" = "$version" ]
  done
}

# Starts a host container on the image, with its data in $root/<host>. More arguments go to docker.
run_impd() {
  local host=$1 image=$2
  shift 2
  local -a privileges backend=(-e "IMP_STORAGE_BACKEND=$storage")
  if [ "$storage" = zfs ]; then
    backend+=(-e "IMP_ZFS_ROOT=${datasets[$host]}" -e IMP_ZFS_ALLOW_UIOMOVE_BUG=1)
  fi
  docker run --rm "$image" cat /usr/local/share/imp/deploy/imp-host.seccomp.json > "$root/seccomp"
  bun testing/e2e-harness/src/upgrade/read-privileges.ts |
    sed "s|^seccomp=.*|seccomp=$root/seccomp|" > "$root/privileges"
  mapfile -t privileges < "$root/privileges"
  [ "${#privileges[@]}" -gt 0 ]
  docker run -d --name "$host" --hostname "$host" "${privileges[@]}" "${backend[@]}" "$@" \
    -v "$root/$host:/var/lib/imp" -e IMP_E2E=1 \
    -e IMP_DEFAULT_IMAGE=ubuntu -e IMP_DEFAULT_MEMORY_MIB=512 -e IMP_DEFAULT_DISK_GIB=4 \
    -e IMP_BUILD_MEMORY_MIB=1024 -e IMP_BUILD_DISK_GIB=8 \
    -e IMP_RAM_BUDGET_MIB=4096 -e IMP_IDLE_TIMEOUT_S=3600 "$image"
}

wait_for_image() {
  local deadline=$((SECONDS + 300))
  until docker exec "$1" impz images list 2> /dev/null | jq -e 'any(.[]; .name == "ubuntu")' > /dev/null; do
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 2
  done
}

# Mounts the data of a host on $root/<host>. With ZFS, the second argument names its dataset.
make_storage() {
  mkdir "$root/$1"
  if [ "$storage" = zfs ]; then
    datasets[$1]=$2
    sudo mount -t zfs "$2" "$root/$1"
    return
  fi
  truncate -s 64G "$root/$1.xfs"
  docker run --rm -v "$root:/work" "$release" mkfs.xfs -q -m reflink=1 "/work/$1.xfs"
  sudo mount -o loop,nosuid "$root/$1.xfs" "$root/$1"
}

remove_host() {
  docker rm -f "$1" > /dev/null 2>&1
  if mountpoint -q "$root/$1"; then
    sudo umount "$root/$1"
  fi
}
