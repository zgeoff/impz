# Saved disks and memory

impd publishes saved disks and Firecracker snapshots as artifacts. A disk artifact holds a disk at a
point in time, and a memory artifact holds the VM state and memory together. SQLite records which
artifacts impd can use and what keeps them alive. The storage backend stores the bytes and frees
blocks when it can. impd can seal published files in the background so another host can verify them.

```mermaid
flowchart LR
    A[Staged bytes] -->|Publish| B[Ready artifact]
    B -->|Seal| C[Manifest digest]
    B -->|Without tags, holders or children| D[Eligible for retention]
    D -->|Mark removing| E[Backend removal]
    E -->|Removal succeeds| F[Delete artifact record]
```

The backend uses the storage key to find the bytes. Use a tag to name an artifact within a scope and
keep it alive. Use a holder to record a use that keeps an artifact alive even without tags.

Read [Guest lifecycle](../guests/lifecycle.md) for when an imp saves or uses these bytes,
[Operations](../state/operations.md) for how impd recovers interrupted work, and [Moves](moves.md)
for when hosts exchange artifacts and hand over an imp.

## Staged bytes

Put the bytes in place before making the artifact record, its tags and its holders visible together.
Capture an imp's disk within the caller's consistency window. If impd restarts before the capture
finishes, impd backs out the interrupted work because a fresh capture could save a different disk.
Once the capture step commits, impd can retry publication under the same storage key. Keep the
operation hold through readback so retention cannot remove the disk before the caller sees the
artifact it created. When capturing a disk with a parent, keep an operation hold on the parent until
the child keeps the parent alive.

Publish Firecracker's state and memory together from staging that its jail can reach. Tie the
artifact identity to the operation so a retry finds the same artifact. When publishing sleep
artifacts, move the sleep tag and release the previous memory holds in the same transaction. Keep
writes to a reused memory image in a separate staged copy so a differential snapshot leaves the
published base intact.

On XFS, impd requires a reflink to capture an imp's disk. Writes to the new file leave the original
intact, and the files share unchanged blocks. impd publishes the staged files by rename and flushes
the directories before committing the record. On ZFS, impd captures an imp's disk as a clone in its
own dataset and marks the source snapshot for deferred destruction so ZFS can destroy the snapshot
when the clone releases it. For staged memory, impd copies both parts into the artifact dataset and
flushes them before removing staging. When copying, impd preserves holes and shares blocks where the
filesystem supports it.

## Tags and holders

Keep the hold check and the write in the same transaction. For an otherwise valid hold, impd returns
`ARTIFACT_MISSING` for a missing record or `ARTIFACT_REMOVING` for a removing record. A checkpoint
label keeps its target until released. impd reserves an imp's `sleep` tag for sleep artifacts and
points it at the latest saved memory. When moving an image name, update its aliases in the same
transaction. impd refuses a direct write over an alias or an image write over a template's name.
Check tag conflicts at commit as well as before capture, because another writer can take the name
during capture.

A pin can keep a checkpoint after its imp releases the label and its own hold. After a successful
ZFS disk restore, impd holds the origin checkpoint. At startup, impd recovers legacy ZFS checkpoint
holds from disk origins.

## Seals

Keep published parts immutable so the sealer can hash them without an imp lock. The sealer hashes a
canonical OCI manifest that binds the part digests and lengths to the artifact kind, its metadata at
sealing and its parent's digest. impd seals parents before children. Local IDs, tags and holders
stay outside the digest, so two records can seal to the same digest and keep separate storage keys.
Use an image's source digest, when present, to track its input. Use its manifest digest to identify
the artifact's sealed contents.

Use a ready artifact locally before it is sealed. The sealer backs off after failures and can leave
migrated artifacts deferred until a caller needs their digest. A caller waiting for a seal gets an
error after repeated failures while the sealer keeps retrying. A wait also ends on cancellation or
removal. If retention marks the record during hashing, the sealer discards its result. impd can
clone a migrated ZFS checkpoint as a snapshot. The file sealer cannot open that snapshot as a disk
file.

## Artifact sets

Use an OCI index to group sealed artifacts into a set for a registry or peer. impd holds the
artifacts and their parents before making the set available. For a registry, impd uploads missing
blobs by digest and puts the index last. For a peer, impd stores the index locally and serves the
blobs from held artifacts. On publication failure, keep the caller's holds because a repository can
store the index before losing its reply.

When fetching a set, impd takes each parent from the set or uses a ready local artifact with the
required digest. impd reuses ready artifacts with matching IDs and digests and refuses reserved IDs
or conflicts with IDs or retained tags. impd checks the part layout and verifies the lengths and
digests of new bytes as it stages them within the disk budget. Keep the records, tags and holds in
one transaction. Claim a new ID under the database writer before moving files to the storage key for
that ID so concurrent fetches cannot overwrite the files of the fetch that claimed the ID.

impd can transfer file parts between XFS and ZFS and skips all-zero blocks when writing fetched disk
and memory parts. For a ZFS move, impd can use a separate manifest form for a full `zfs send` of the
saved disk's base snapshot. To stage a new stream, impd needs negotiated bounds and a ZFS receiver.
The receiver verifies the stream, limits staging with a dataset quota and checks the received
dataset and disk before publication.

## Disk admission

Any free space a preflight check finds stays available to other operations. Reserve space through
the shared disk budget before writing so concurrent operations cannot use the same free space.

## Reclaiming storage

Retention marks a record `removing` when it has no tags, holders or child records. Keep that mark
until backend removal succeeds so impd can retry after a failure and refuse new holds in the
meantime. A child keeps its parent until the child's record goes away.

A sweep never waits for other work. It lists the storage first and reads the names in the database
after. Record the name of new files before you create them, or keep the name in memory until their
row commits, so a sweep keeps the files of work that starts beside it. The sweep removes folders
right after it reads the names, with no wait in between. On ZFS it matches each dataset by its guid
before it removes one, because newer work can use a name again. When sweeping, count removing
records and queued or running operations as references. Clear recognized staging that has no queued
or running operation. Preserve unnamed saved data by default because a lost or older database can
account for a missing record. Users can opt in to removing that data with
`impz system gc --orphans`.

On XFS, unlinking an artifact leaves blocks shared by other reflinks available to those files. On
ZFS, impd can retire a dataset and remove the artifact record while ZFS still needs its snapshots.
Leave a retired dataset in place while it has an unmarked snapshot. When all its snapshots are
marked, impd can promote a clone of the newest snapshot to move the dependencies off the retired
dataset. Skip clones under the ZFS `staging` dataset when choosing a clone to promote. A pinned
checkpoint from the legacy layout can outlive its imp on either backend. XFS moves its files to
retired storage, and ZFS keeps its snapshot on the retired dataset. Keep resolving legacy storage
keys after retirement so the checkpoint is still usable.
