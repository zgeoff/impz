# Backups

impd reads the settings of each imp and copies its disk, one imp at a time. The manifest holds each
imp's settings and the list of its copied files, so a restore of an imp never needs a copy of the
database. An imp can be missing from a backup even when the run succeeds. Use the manifest in the
selected restic snapshot to rebuild stopped imps from disk.

```mermaid
flowchart LR
    DB[SQLite tables] --> Manifest[Manifest]
    Disks[Staged disk copies] --> Manifest
    Manifest --> Snapshot[Restic snapshot]
    Disks --> Snapshot
    DB -->|Optional copy| Snapshot
    Snapshot --> Restore[Restore]
```

The manifest is the inventory of files and metadata that restore uses. A restic snapshot is the
repository's saved copy of that inventory and its files. Backups draw from local checkpoints and
images that impd seals and retains. See [artifacts](./artifacts.md).

impd writes version 2 of the manifest and reads every version, because a backup can be the only copy
of somebody's imps. impd turns a version 1 manifest into the form of version 2 before anything reads
it, so a restore has one path for both. An impd that predates a version cannot read it.

## Metadata and disk copies

impd locks an imp by its ID, so it never copies the disk of another imp with the same name. Under
that lock, one transaction reads the imp's settings and holds its checkpoints and its image, so
clean-up deletes none of them before the upload ends. impd keeps the lock for the disk capture and
releases it before the restic upload, so a running imp can continue during the upload. impd tries to
freeze a running guest's filesystem for the copy. If the freeze succeeds, impd attempts to thaw the
guest even if the copy fails. If freezing fails, impd attempts an unsynced copy. impd copies stopped
and sleeping disks as they stand and marks the stopped ones synced. A restored imp boots from disk
on its next start, even if the source was asleep.

Build the manifest from what the storage backend stages. A checkpoint or image can still be in the
tables after its files are gone, and an XFS staging tree can still hold files from an earlier run.
XFS reuses eligible unchanged copies and removes unlisted imp, checkpoint, and image directories.
ZFS mounts read-only clones and refuses to rebuild with a ZFS mount below the tree. Keep the staged
copies valid until restic finishes reading them. Close the staging tree to drop the ZFS clones and
the XFS copies of running disks and release their holds on shared blocks.

## Gaps in a backup

In the `BackupRun` result and in the manifest, report why each imp was skipped. Skip imps that are
being created, imps that are busy or moving, imps that are gone when you read their state under the
lock, and imps whose disk capture fails. When the user creates an imp with `backup: false`, impd
leaves its disk and checkpoints out and records the exclusion in the run result, snapshot tags, and
manifest. The manifest lists the skipped imps apart from the excluded ones, each with its ID,
project and name, because a restore may use an older copy of a skipped imp and never of an excluded
one. impd also refuses to make a template from an excluded imp, because templates are backed up as
images. With `IMP_BACKUP_DATABASE` enabled, the SQLite copy can still carry the excluded imp's
metadata.

## Restore points

Use snapshot tags when you know the imp's plain name. Use the manifest to match by ID or by name and
project. For a single imp, search newest first at or before the requested time. Keep searching if
the snapshot has no entry for the imp. Stop with `PRECONDITION_FAILED` if you find a matching
exclusion. Some version 1 manifests record an exclusion by its plain name alone. When a restore by
name matches only such an exclusion, use the database copy if present. Search older snapshots if the
copy identifies only other imps with the same name as excluded. Refuse the restore by name if the
unresolved exclusion could still refer to the requested imp. For a bulk restore, use the newest
snapshot within the time limit, and report the imps that it excluded or skipped.

## Rebuilding imps and access

Check all the imp names and host labels before writing, because an imp in a project can share a host
label with an imp outside a project. Make the same checks when restoring onto a host with existing
imps. impd keeps a restored imp's ID if the ID is free.

Restore the CPU limit and weight from the manifest. When the limit is above the destination host's
cores, impd lowers it to the core count and reports the change in the restore's result. Never make a
restored imp public. The manifest records only that the imp was public, and the result lists those
imps so the user can expose them again.

An imp's captured disk is whole without its image. So impd restores an imp whose image is missing
from the backup or cannot be restored, and reports the image. impd can reuse a local image with the
recorded digest.

impd downloads all of an imp's files before the imp exists. It writes the checkpoints in manifest
order, and then the captured disk, each over a clone of the one before it, so unchanged blocks stay
shared. The restore holds those files, so a clean-up leaves them alone. One commit then makes the
imp with its checkpoints and grants, so a restore that fails or is cut off before that commit leaves
no imp. If impd stops after the commit, it finishes the create at its next start, so the imp comes
back whole. When the manifest includes block usage for a disk or checkpoint, impd reserves twice
that amount.

When an imp fails, impd tries to remove the empty networks that its restore made. After a bulk
restore fails, imps restored earlier or earlier metadata writes can remain.

With `IMP_BACKUP_DATABASE` enabled, the manifest also holds the named token records and the secret
definitions, and the snapshot holds a SQLite copy with the move ticket secrets scrubbed from it. A
bulk restore imports those records from the manifest while keeping existing records that conflict. A
version 1 manifest holds no such records, so impd reads them from its SQLite copy. Open that copy
separately from the live database so impd can migrate an older copy and import records without
replacing host state. impd refuses a manifest with a path that leads out of the backup, so an
altered manifest cannot make a restore write elsewhere on the host. Host-held secret values and
signing keys stay outside the backup.

Match the imp's grants to the destination host's current secrets by name and apply the saved
restrictions. In backups and moves, list scoped grants separately from grants with only a filter so
older hosts cannot widen access. For a scoped grant, keep its pinned repository IDs and require the
same GitHub App client ID and permissions on the destination. Skip a scope with unknown fields or
kinds, and one with no owner, such as a scope in a backup taken before scopes named their owner.
Leave a GitHub App grant without a scope out of the backup or move, so a destination secret of the
same name and another kind never takes it. If the host refuses a grant, impd reports it and keeps
the restored imp.

## Finishing a bulk restore

When an imp or its image fails in a bulk restore, impd reports it and restores the others.

Running the same bulk restore again finishes it, and retries each image that is not on the host.
impd matches imps by ID, and never replaces or changes an imp that the host already holds, because
the imp may have run since. impd records which backup an unfinished bulk restore reads, and the
rerun reads that backup even when its time now picks a newer one. The host may have backed itself up
since, and that backup holds only the imps that came back. For the same reason, impd's retention
forgets no backup until the restore is finished.

The rerun needs no `merge`. A bulk restore of any other backup needs it when the host has imps.

## Repository access

Configure a repository to use the backup routes. Require authority to manage the host for run,
restore, and check. Hold the backup lock when you check whether the credentials still work, before
accessing the repository. The lock keeps run, restore, and check from overlapping within one daemon.
When a command takes a repository lock, Restic handles locks held by other processes.
