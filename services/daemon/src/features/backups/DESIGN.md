# Backups off the host

A run copies every imp to a restic repository, with the images, the definitions of secrets and the
tokens of the host. A restore brings back one imp, or the whole host. Backups are off until the host
names a repository.

## What a run saves

A run never waits for an imp and never wakes one. It leaves out a busy imp and says so in its
report. A guest that runs is frozen while impd copies its disk, and works on during the upload. An
imp that sleeps or is stopped keeps the copy that the last run made, for as long as its disk doesn't
change. restic then finds the same files as before and reads none of them.

The images, the secrets and the tokens belong to other services. Each gives this feature a part: it
reads its own data for a backup, and writes it back in a restore. A field that a service adds to its
part needs no change here. A part never holds the value of a secret.

## What a restore can read

The manifest names everything in a backup, and has a version. impd reads every version that a
release from 9.0.0 on wrote, because a backup can be the only copy of an imp that its owner has.
When a newer impd wrote something that this one can't read, the restore is refused before it changes
anything.

Files of the imp that are still on the host are held and not downloaded, because saved files never
change. An imp that slept or was stopped in the last run, and was destroyed since, comes back from
the copy that the run kept. Its checkpoints keep their IDs. A copy beside its original shares each
checkpoint whose files are still on the host, and the files stay until nothing holds them.

An imp appears whole, in one commit, or not at all. An image that can't come back stops nothing,
because the disk of an imp is complete without it. When impd stops in the middle of a restore of the
whole host, repeat the same restore. It goes on with the same backup, brings back the imps that are
missing, and leaves the others alone. Until it ends, no old backup is forgotten.

## Work that waits its turn

Runs, restores, checks and prunes take turns. impd checks the caller's credential again when the
turn of a call comes, because a token can be removed while the call waits.

Each run, restore and check that a caller asks for is a stored operation, which holds its report.
When impd stops in the middle, the operation fails with `INTERRUPTED`, and its message says what to
do. The runs, prunes and checks that the feature starts by itself store no operation.

A cancel ends a run before its upload is done, and a restore before its next imp. The imps that are
back stay. A cancelled run counts as no failure, and a cancelled check reports no damage.

A run is due by the time since the last one that worked. The feature looks every five minutes, so a
restart delays no run. When none has worked for two intervals, impd warns with `BACKUP_OVERDUE`.
Anyone who reaches `/health` can read that warning. So it has the code of the last failure, and not
the message, which can name the repository.
