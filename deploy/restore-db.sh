#!/bin/bash
# Put a copy of impd's database back on the imp host, on XFS or ZFS.
#
#   deploy/restore-db.sh <copy>
#
# <copy> is the path that `impz system copy-database` or deploy/upgrade.sh printed, a
# database that an earlier run saved, or any file on the host that such a copy
# was kept in. Everything that changed in
# the database since the copy is lost: imps' records and access
# (docs/guides/operations.md#restore-sqlite).
#
# 1. Finds the data directory: /var/lib/imp on an XFS host. On a ZFS host that
#    directory is empty, since the container mounts the dataset itself, so the
#    dataset is mounted here too, in a temporary directory, until step 4.
# 2. Writes the copy beside the database. Until here imp-host runs on, so a
#    missing copy or dataset changes nothing.
# 3. Stops imp-host, which sleeps every awake imp. Saves the database it left
#    in a new directory, db/before-restore-<time>.<random>, then puts the copy
#    in its place by rename.
# 4. Starts imp-host, also when step 3 fails with the old database in place.
#
# It can run again after any failure, and with the same copy: it never changes
# the copy, and each run saves the database it replaces in its own directory.
#
# Env: IMP_HOST_ENV_FILE (default /etc/imp/imp-host.env) says which storage the
#      host has. IMP_HOST_DATA_DIR defaults to /var/lib/imp.
set -euo pipefail

here=${BASH_SOURCE[0]%/*}
[ "$here" != "${BASH_SOURCE[0]}" ] || here=.
# shellcheck source=deploy/lib/host-env.sh
. "$here/lib/host-env.sh"

container=imp-host
env_file=${IMP_HOST_ENV_FILE:-/etc/imp/imp-host.env}
data_dir=${IMP_HOST_DATA_DIR:-/var/lib/imp}

mounted=
staged=
stopped=
# set while the database is not whole, when impd must not start on it
broken=
# set once the copy is in place: where the database it replaced is
placed=

die() {
  echo "restore-db: $1" >&2
  exit 1
}

# env_value NAME: what the env file's last NAME= line says
env_value() {
  trim_lines "$env_file" | sed -n "s/^$1=//p" | tail -n 1
}

# a mount left behind keeps no host down, so imp-host still starts
unmount_dataset() {
  [ -n "$mounted" ] || return 0
  if umount "$mounted"; then
    rmdir "$mounted"
  else
    echo "restore-db: cannot unmount $mounted; run: umount $mounted" >&2
  fi
  mounted=
}

finish() {
  local status=$?
  trap - EXIT
  # the terminal may be gone: a message that cannot be printed, or another
  # signal, must not keep imp-host stopped
  trap '' HUP INT TERM PIPE
  set +e
  [ "$status" != 0 ] || exit 0
  [ -z "$staged" ] || rm -f "$staged" "$staged-wal"
  unmount_dataset
  if [ -n "$broken" ]; then
    echo "restore-db: failed; $container is stopped with no whole database, and the one before is saved in $broken. Fix the cause and run this again" >&2
  elif [ -n "$stopped" ]; then
    if [ -n "$placed" ]; then
      echo "restore-db: failed after it put $copy in place, starting $container on it; the database it replaced is in $placed" >&2
    else
      echo "restore-db: failed; the database is as it was, starting $container again" >&2
    fi
    systemctl start "$container" || echo "restore-db: $container did not start; see journalctl -u $container" >&2
  else
    echo "restore-db: failed; nothing changed" >&2
  fi
  exit "$status"
}

if [ $# != 1 ]; then
  echo "usage: restore-db.sh <copy>, such as $data_dir/db-copies/before-upgrade.sqlite" >&2
  exit 2
fi
copy=$1

trap finish EXIT
trap_signals() {
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}
trap_signals

root=$data_dir
storage=$(env_value IMP_STORAGE_BACKEND)
case ${storage:-xfs} in
  xfs) ;;
  zfs)
    dataset=$(env_value IMP_ZFS_ROOT)
    [ -n "$dataset" ] || die "$env_file says IMP_STORAGE_BACKEND=zfs with no IMP_ZFS_ROOT"
    root=$(mktemp -d)
    mounted=$root
    if ! mount -t zfs "$dataset" "$root"; then
      mounted=
      rmdir "$root"
      die "cannot mount $dataset"
    fi
    ;;
  *) die "$env_file says IMP_STORAGE_BACKEND=$storage; want xfs or zfs" ;;
esac

# the path as impd names it, in the data directory it sees
source=$copy
case $copy in "$data_dir"/*) source=$root/${copy#"$data_dir"/} ;; esac
[ -f "$source" ] || die "no $copy on this host, whose storage is ${storage:-xfs}"
db=$root/db
[ -d "$db" ] || die "no $data_dir/db on this host, whose storage is ${storage:-xfs}"

staged=$db/imp.sqlite.restore
rm -f "$staged" "$staged-wal"
(
  umask 077
  cp "$source" "$staged"
  # a database that an earlier run saved may have changes only in its journal
  [ ! -f "$source-wal" ] || cp "$source-wal" "$staged-wal"
)
sync -f "$staged"

stopped=1
systemctl stop "$container"

saved=$(mktemp -d "$db/before-restore-$(date +%Y%m%d-%H%M%S).XXXXXX")
for file in imp.sqlite imp.sqlite-wal imp.sqlite-shm; do
  [ ! -e "$db/$file" ] || cp -p "$db/$file" "$saved/"
done
sync -f "$saved"
shown=$data_dir/db/${saved##*/}

# The old journal goes first: SQLite would read it into the copy. No signal
# stops the swap halfway.
trap '' HUP INT TERM
broken=$shown
rm -f "$db/imp.sqlite-wal" "$db/imp.sqlite-shm"
mv -f "$staged" "$db/imp.sqlite"
[ ! -f "$staged-wal" ] || mv -f "$staged-wal" "$db/imp.sqlite-wal"
broken=
staged=
placed=$shown
trap_signals
sync -f "$db"

unmount_dataset
if ! systemctl start "$container"; then
  trap - EXIT
  die "put $copy back, but $container did not start; see journalctl -u $container. The database it replaced is in $shown"
fi
echo "restore-db: put $copy back and started $container; the database it replaced is in $shown"
