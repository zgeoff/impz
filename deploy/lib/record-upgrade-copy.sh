#!/bin/bash
# Run in the new image with the old daemon stopped and its data mounted.
set -euo pipefail
copy=$1
began=$2
[[ $began =~ ^[0-9]{1,10}$ ]]
[[ $copy == */db-copies/*.sqlite && -f $copy && ! -e $copy-wal && ! -e $copy-journal ]]
db=${copy%/db-copies/*}/db
[ -f "$db/imp.sqlite" ]
host=$(cat "$db/../tailnet-names/host-id")
[[ $host =~ ^[0-9a-f]{32}$ ]]
digest=$(sha256sum < "$copy")
digest=${digest%% *}
[[ $digest =~ ^[0-9a-f]{64}$ ]]
receipt=$db/upgrade-$digest
umask 077
# A retry cannot make an earlier copy look newer.
if [ ! -f "$receipt" ]; then
  temporary=$(mktemp "$db/.record.XXXXXX")
  trap 'rm -f "$temporary"' EXIT
  marker=$(sqlite3 -bail -batch -init /dev/null "$db/imp.sqlite" "
    PRAGMA synchronous = FULL;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS upgrade_markers (digest text PRIMARY KEY, marker text NOT NULL);
    INSERT INTO upgrade_markers VALUES ('$digest', lower(hex(randomblob(16))));
    SELECT marker FROM upgrade_markers WHERE digest='$digest';
    COMMIT;")
  [[ $marker =~ ^[0-9a-f]{32}$ ]]
  printf '%s %s %s\n' "$began" "$host" "$marker" > "$temporary"
  # Never open this link with SQLite. A database replacement breaks the
  # association even if the replacement comes from this host.
  ln "$db/imp.sqlite" "$receipt.source"
  ln "$temporary" "$receipt"
fi
[ "$db/imp.sqlite" -ef "$receipt.source" ]
read -r recorded identity expected < "$receipt"
[[ $expected =~ ^[0-9a-f]{32}$ ]]
actual=$(sqlite3 -bail -batch -init /dev/null "$db/imp.sqlite" "SELECT marker FROM upgrade_markers WHERE digest='$digest'")
[ "$actual" = "$expected" ]
[[ $identity == "$host" && $recorded =~ ^[1-9][0-9]{0,9}$ ]]
((recorded <= began && began - recorded < 604800))
if [ -n "${3:-}" ]; then
  printf '%s\n' "$3" > "$db/restore-image"
fi
sync -f "$receipt"
