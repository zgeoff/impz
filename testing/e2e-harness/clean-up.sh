#!/bin/bash
# Fills a host on the release, upgrades it, and checks which files its storage clean-up removes.
# IMP_STORAGE_BACKEND=zfs runs it on the pool that IMP_ZFS_ROOT names. Without it, it runs on XFS.
set -Eeuo pipefail
trap 'echo "Clean-up rehearsal failed at line $LINENO" >&2' ERR

# shellcheck source=testing/e2e-harness/release-host.sh
source "${BASH_SOURCE[0]%/*}/release-host.sh"
require_runner
pull_images

storage=${IMP_STORAGE_BACKEND:-xfs}
root=$(mktemp -d "/var/tmp/clean-up-$storage.XXXXXXXX")
host=$(basename "$root")

cleanup() {
  local status=$?
  trap - EXIT ERR
  set +e
  if [ "$status" != 0 ]; then docker logs --tail 80 "$host" >&2; fi
  remove_host "$host" || exit 1
  rm -rf --one-file-system "$root"
  exit "$status"
}
trap cleanup EXIT

backend=(-e "IMP_STORAGE_BACKEND=$storage")
if [ "$storage" = zfs ]; then
  mkdir "$root/$host"
  backend+=(-e "IMP_ZFS_ROOT=$IMP_ZFS_ROOT" -e IMP_ZFS_ALLOW_UIOMOVE_BUG=1)
else
  make_xfs "$host"
fi

start_host() {
  run_impd "$host" "$1" "${backend[@]}"
  wait_for_image "$host"
}

stop_host() {
  docker stop -t 120 "$host"
  docker rm "$host"
}

impz() {
  docker exec "$host" impz "$@"
}

in_host() {
  docker exec "$host" "$@"
}

write_marker() {
  impz exec "$1" -- sh -c "echo $2 > /var/lib/marker && echo $2 > /dev/shm/marker && sync"
}

check_equal() {
  [ "$2" = "$3" ] || {
    echo "Expected $1 to be $2, observed $3" >&2
    return 1
  }
}

check_marker() {
  check_equal "$2 in $1" "$3" "$(impz exec "$1" -- cat "$2")"
}

read_boot() {
  impz exec "$1" -- cat /proc/sys/kernel/random/boot_id
}

# Prints the entries of one list of a clean-up's report, sorted, as "<kind> <id>" with commas.
read_entries() {
  jq -er --arg list "$1" '[.[$list][] | "\(.kind) \(.id)"] | sort | join(",")'
}

check_clean_up() {
  local list=$1 expected=$2 report entries
  shift 2
  report=$(impz system gc "$@")
  entries=$(read_entries "$list" <<< "$report")
  check_equal "the $list list of gc $*" "$expected" "$entries"
}

echo "Fill the released host on $storage"
start_host "$release"
for name in resting halted busy; do
  impz create "$name" > /dev/null
  write_marker "$name" "$name"
done
resting_boot=$(read_boot resting)
for label in first second; do
  write_marker busy "$label"
  impz checkpoints create busy "$label" > /dev/null
done
write_marker busy busy
impz fork --memory busy twin > /dev/null
impz sleep resting > /dev/null
impz stop halted > /dev/null

count_templates() {
  in_host sqlite3 -readonly -cmd '.timeout 2000' /var/lib/imp/db/imp.sqlite \
    "SELECT count(*) FROM artifacts WHERE kind = 'boot-template' AND state = 'ready'"
}
deadline=$((SECONDS + 120))
until [ "$(count_templates)" -gt 0 ]; do
  [ "$SECONDS" -lt "$deadline" ] || {
    echo "The released host made no boot template" >&2
    exit 1
  }
  sleep 2
done

echo "Upgrade it, and expect a clean-up to list none of its files"
stop_host
start_host "$candidate"
check_clean_up dropped '' --orphans --dry-run
check_clean_up kept '' --dry-run

echo "Leave files that nobody holds, and expect the list to hold those alone"
ended=new-01900000-0000-7000-8000-000000000001
unnamed=nobody-holds-this
stray=01900000-0000-7000-8000-000000000002
plant() {
  local folder=/var/lib/imp/$1/$3
  in_host mkdir -p "$folder"
  if [ "$storage" = zfs ]; then
    in_host zfs create -o mountpoint=legacy "$IMP_ZFS_ROOT/$2/$3"
    in_host mount -t zfs "$IMP_ZFS_ROOT/$2/$3" "$folder"
  fi
  in_host sh -c "echo left > $folder/rootfs.ext4"
}
plant artifacts artifacts "$ended"
plant artifacts artifacts "$unnamed"
if [ "$storage" = zfs ]; then
  in_host zfs create -o mountpoint=legacy "$IMP_ZFS_ROOT/disks/$stray"
else
  plant imps '' "$stray"
fi
finished="artifact $ended"
all="artifact $ended,artifact $unnamed,imp $stray"
if [ "$storage" = zfs ]; then
  # a fork that a crash cut short leaves its snapshot on the disk of its source
  disk=$(impz get halted | jq -er .id)
  left=$IMP_ZFS_ROOT/disks/$disk@fork-left
  in_host zfs snapshot "$left"
  finished+=",snapshot $left"
  all+=",snapshot $left"
fi
check_clean_up dropped "$finished" --dry-run
check_clean_up kept "artifact $unnamed,imp $stray" --dry-run
check_clean_up dropped "$all" --orphans --dry-run

echo "Clean up, and expect the list to be empty after"
check_clean_up dropped "$all" --orphans
check_clean_up dropped '' --orphans --dry-run
for folder in "artifacts/$ended" "artifacts/$unnamed" "imps/$stray"; do
  # the word comes from inside the host, so a check that never ran can't pass for a removal
  state=$(in_host sh -c "if test -e /var/lib/imp/$folder; then echo there; else echo gone; fi")
  check_equal "$folder after the clean-up" gone "$state"
done

echo "Clean up again and again while checkpoints, sleeps and forks save files"
save_files() {
  local round
  for round in 1 2 3; do
    write_marker busy "round-$round"
    impz checkpoints create busy "round-$round" > /dev/null
    impz fork --memory busy "copy-$round" > /dev/null
    impz sleep busy > /dev/null
    impz start busy > /dev/null
  done
}
impz start busy > /dev/null
save_files &
saving=$!
passes=0
while kill -0 "$saving" 2> /dev/null; do
  report=$(impz system gc --orphans)
  # A sweep may take the snapshot of a fork that has its clone already.
  report=$(jq -c '.dropped |= map(select(.kind != "snapshot"))' <<< "$report")
  entries=$(read_entries dropped <<< "$report")
  check_equal "a clean-up beside work" '' "$entries"
  passes=$((passes + 1))
done
wait "$saving"
[ "$passes" -ge 3 ]
echo "$passes clean-ups ran beside the work"

echo "Expect every imp and checkpoint to hold its bytes, before and after a restart"
for round in 1 2 3; do
  check_marker "copy-$round" /dev/shm/marker "round-$round"
  check_marker "copy-$round" /var/lib/marker "round-$round"
  impz remove "copy-$round" > /dev/null
done
check_marker twin /dev/shm/marker busy
impz sleep twin > /dev/null
stop_host
start_host "$candidate"
check_clean_up dropped '' --orphans
check_equal "the boot of resting" "$resting_boot" "$(read_boot resting)"
check_marker resting /dev/shm/marker resting
check_marker twin /dev/shm/marker busy
impz start halted > /dev/null
check_marker halted /var/lib/marker halted
for label in first second round-1 round-3; do
  checkpoint=$(impz checkpoints list busy | jq -er --arg label "$label" '.[] | select(.label == $label) | .id')
  impz checkpoints restore busy "$checkpoint" > /dev/null
  check_marker busy /var/lib/marker "$label"
done
impz create later > /dev/null
write_marker later later
stop_host
echo "The clean-up of $storage removed what nobody holds, and nothing else"
