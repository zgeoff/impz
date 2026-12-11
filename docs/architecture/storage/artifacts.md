# Saved disks and memory

impd publishes saved disks and Firecracker snapshots as artifacts. A disk artifact holds a disk at a
point in time, and a memory artifact holds the VM state and memory together. SQLite records which
artifacts impd can use and what keeps them alive. The storage backend keeps their bytes and decides
when it can free the blocks. impd can seal published files in the background for verification by
another host.

```mermaid
flowchart LR
    A[Staged bytes] -->|Publish| B[Ready artifact]
    B -->|Seal| C[Manifest digest]
    B -->|Without tags, holders or children| D[Eligible for retention]
    D -->|Mark removing| E[Backend removal]
    E -->|Removal succeeds| F[Delete artifact record]
```

A storage key tells the backend where to find the bytes. A tag names an artifact within a scope and
keeps it alive. A holder records a use that keeps an artifact alive independently of its tags.

Read [Guest lifecycle](../guests/lifecycle.md) for when an imp saves or uses these bytes,
[Operations](../state/operations.md) for how impd recovers interrupted work, and [Moves](moves.md)
for when hosts exchange artifacts and hand over an imp.

## Staged bytes

Make the artifact record, its tags and its holders visible together, with the bytes already in
place. Capture an imp's disk within the caller's consistency window. If impd restarts before the
capture finishes, impd backs out the interrupted work because a fresh capture could save a different
disk. Once the capture step commits, impd can retry publication under the same storage key. Keep the
operation hold through readback so retention cannot take the disk before the creating caller sees
it. When a capture names a parent, protect the parent with an operation hold until the child takes
over.

Publish Firecracker's state and memory together from staging that its jail can reach. Tie the
artifact identity to the operation so a retry finds the same artifact. Sleep publication moves the
sleep tag and releases the memory holds it replaces in the same transaction. Keep writes to a reused
memory image in a separate staged copy so a differential snapshot leaves the published base intact.

On XFS, impd captures an imp's disk with a required reflink, which gives the new file its own writes
while sharing unchanged blocks. impd publishes the staged files by rename and flushes the
directories before committing the record. On ZFS, impd captures an imp's disk as a clone in its own
dataset and marks the source snapshot for deferred destruction so it can go when the clone releases
it. For staged memory, impd copies both parts into the artifact dataset and flushes them before
removing staging. The copy preserves holes and shares blocks where the filesystem supports it.

## Tags and holders

Keep the hold check and the write in the same transaction. For an otherwise valid hold, impd returns
`ARTIFACT_MISSING` for a missing record or `ARTIFACT_REMOVING` for a removing record. A checkpoint
label keeps its target until released. impd reserves an imp's `sleep` tag for sleep artifacts and
lets it follow the latest saved memory. Image names can move, and their aliases follow in the same
transaction. impd refuses a direct write over an alias or an image write over a template's name.
Check tag conflicts at commit as well as before capture, because another writer can take the name
during capture.

A pin can keep a checkpoint after its imp releases the label and its own hold. After a successful
ZFS disk restore, impd holds the origin checkpoint. At startup, impd recovers legacy ZFS checkpoint
holds from disk origins.

## Seals

Keep published parts immutable so the sealer can hash them without an imp lock or the storage gate.
The sealer hashes a canonical OCI manifest that binds the part digests and lengths to the artifact
kind, its metadata at sealing and its parent's digest. impd seals parents before children. Local
IDs, tags and holders stay outside the digest, so two records can seal to the same digest and keep
separate storage keys. Use an image's source digest, when present, to track its input. Use its
manifest digest to identify the artifact's sealed contents.

A ready artifact can serve local work before sealing. The sealer backs off after failures and can
leave migrated artifacts deferred until a caller needs their digest. A caller waiting for a seal
gets an error after repeated failures while the sealer keeps retrying. A wait also ends on
cancellation or removal. If retention marks the record during hashing, the sealer discards its
result. A migrated ZFS checkpoint is still a snapshot that impd can clone, but the file sealer
cannot open it as a disk file.

## Artifact sets

A set is an OCI index that names a group of sealed artifacts for a registry or peer. impd holds the
artifacts and their parents before making the set available. For a registry, impd uploads missing
blobs by digest and puts the index last. For a peer, impd stores the index locally and serves the
blobs from held artifacts. The publish operation leaves caller holds in place on failure because a
repository can store the index before losing its reply.

A fetch takes a parent from the set or a ready local artifact with the required digest. It reuses
ready artifacts with matching IDs and digests and refuses reserved IDs or conflicts with IDs or
retained tags. It checks the part layout and verifies the lengths and digests of new bytes as it
stages them within the disk budget. Keep the records, tags and holds in one transaction. Claim a new
ID under the database writer before moving files to its key, so concurrent fetches cannot overwrite
the winner's storage.

File parts can cross between XFS and ZFS, and impd skips all-zero blocks when writing fetched disk
and memory parts. A ZFS move can use a full `zfs send` of the saved disk's base snapshot as a
separate manifest form. To stage a new stream, impd needs negotiated bounds and a ZFS receiver. The
receiver verifies the stream, limits staging with a dataset quota and checks the received dataset
and disk before publication.

## Reclaiming storage

Retention marks a record `removing` when it has no tags, holders or child records. Keep that mark
until backend removal succeeds so impd can retry after a failure and refuse new holds in the
meantime. A child keeps its parent until the child's record goes away. Hold the storage gate when
moving staged files or sweeping unnamed storage. The sweep counts removing records and queued or
running operations as references. It clears recognized staging without a queued or running
operation. It preserves unnamed saved data by default because a missing record can come from a lost
or older database. The user can opt in to removing that data with `impz gc --orphans`.

On XFS, unlinking an artifact leaves blocks shared by other reflinks available to those files. On
ZFS, impd can retire a dataset and remove the artifact record while ZFS still needs its snapshots.
Reclaim leaves a retired dataset in place while it has an unmarked snapshot. When all its snapshots
are marked, reclaim can promote a clone of the newest snapshot to move the dependencies off the
retired dataset. Reclaim skips promotion of clones under the ZFS `staging` dataset. A pinned
checkpoint from the legacy layout can outlive its imp on either backend. XFS moves its files to
retired storage, and ZFS keeps its snapshot on the retired dataset. Keep resolving legacy storage
keys after retirement so the checkpoint is still usable.
