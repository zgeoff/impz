# Backups

impd pairs one consistent view of its SQLite metadata with disk copies taken one imp at a time. The
metadata says what impd set out to copy, and the copies determine what it can list as captured. An
imp can be missing from a backup even when the run succeeds. Restore uses the manifest in the
selected restic snapshot to rebuild stopped imps from disk.

```mermaid
flowchart LR
    DB[SQLite copy] --> Manifest[Manifest]
    Disks[Staged disk copies] --> Manifest
    Manifest --> Snapshot[Restic snapshot]
    Disks --> Snapshot
    DB -->|Optional| Snapshot
    Snapshot --> Restore[Restore]
```

The manifest is the inventory of files and metadata that restore uses. A restic snapshot is the
repository's saved copy of that inventory and its files. [Artifacts](./artifacts.md) describes how
impd seals and retains the local checkpoints and images that backups draw from.

## Metadata and disk copies

Use the SQLite copy for imp settings and artifact references, then try the imp lock by ID to copy
its disk. Read the current state by ID under the lock so a namesake with a different ID cannot
supply the disk. The lock covers disk capture, so a running imp can continue while restic uploads
the result. impd tries to freeze a running guest's filesystem for the copy. If the freeze succeeds,
impd attempts to thaw the guest even if the copy fails. If freezing fails, impd attempts an unsynced
copy. impd copies stopped and sleeping disks as they stand and marks the stopped ones synced. A
restored imp boots from disk on its next start, even if the source was asleep.

Build the manifest from what the storage backend actually stages. A checkpoint or image can
disappear after the metadata copy, and an XFS staging tree can still hold files from an earlier run.
XFS reuses eligible unchanged copies and removes unlisted imp, checkpoint, and image directories.
ZFS mounts read-only clones and refuses to rebuild with a ZFS mount below the tree. Keep the staged
copies valid until restic finishes reading them. Closing the tree drops the ZFS clones and the XFS
copies of running disks so those copies release their holds on shared blocks.

## Gaps in a backup

`BackupRun` reports skips for imps marked creating in the SQLite copy, busy or moving, gone by the
locked read, or failing during disk capture. Those reasons belong to the run result. When the user
creates an imp with `backup: false`, impd leaves its disk and checkpoints out and records the
exclusion in the run result, snapshot tags, and manifest. The manifest records its ID, project,
name, and reason, so restore can distinguish an exclusion from a missed copy. impd also refuses to
make a template from that imp, because templates are backed up as images. With `IMP_BACKUP_DATABASE`
enabled, the SQLite copy can still carry the excluded imp's metadata.

## Restore points

Use snapshot tags when the imp's plain name is known and the manifest to match by ID or by name and
project. For a single imp, search newest first at or before the requested time. A missing entry
allows the search to continue. A matching exclusion stops the search with `PRECONDITION_FAILED`.
When an exclusion by plain name alone is all that matches a restore by name, use the database copy
if present. Search older snapshots if the copy identifies only namesakes as excluded. Refuse the
restore by name if the unresolved exclusion could still refer to the requested imp. For a bulk
restore, use the newest snapshot within the time limit and report its exclusions.

## Rebuilding imps and access

Check all the imp names and host labels before writing, because an imp in a project can share a host
label with an imp outside a project. A bulk restore onto a host with imps requires `--merge`, and
merge still refuses collisions. impd keeps a restored imp's ID if it is free.

Restore needs an image entry for the imp's image digest, and can reuse a local image with that
digest. Replay checkpoints in manifest order onto one disk before writing the final captured disk,
so unchanged blocks can stay shared. For each disk and checkpoint, impd reserves twice the block
usage when the manifest records it. impd tries to remove a failed imp and its newly created empty
networks. Earlier imps or metadata writes can remain after a bulk restore fails.

impd scrubs move ticket secrets from the SQLite copy before including it. A bulk restore can import
named token records and secret definitions from that copy while keeping existing records that
conflict. impd checks the copy's path before extracting it and opens it separately from the live
database, so it can migrate an older copy and import records without replacing host state. Host-held
secret values and signing keys stay outside the backup. An imp's grants bind by name to the
destination host's current secrets, with their saved filters. Keep filtered grants separate in the
manifest so an older impd cannot turn a filtered grant into access to the whole upstream host. If a
grant cannot be made, impd reports it and keeps the restored imp.

## Repository access

The backup routes require a configured repository. Run, restore and check require authority to
manage the host. Check credential liveness inside the backup lock before touching the repository.
That lock serializes run, restore, and check within one daemon. When a command takes a repository
lock, Restic handles locks held by other processes.
