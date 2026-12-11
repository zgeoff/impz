# Artifacts

- **Status:** draft

Read this before you change impd's artifact store, its references or its retention.

Images, templates, checkpoints, sleep snapshots and boot templates become one record, the artifact.
An artifact gets a stable ID when it is created, and a background seal records its content digest
after, so a checkpoint takes no longer than it does now. impd keeps every artifact's tags and
holders in its references tables, and removes an artifact only when it has no tag, no holder and no
child artifact. To share images across the fleet, and for [moves](./moves.md) once a move publishes
to `peer`, impd publishes a set of artifacts in the OCI layout to a peer or a registry. Backups stay
on restic.

To give a move a new kind of artifact, add the kind to `ArtifactKind` and to the part rule under
[Fetch](#fetch), then build the move as [moves](./moves.md) describes.
[Builder decides](#builder-decides) lists what this doc leaves to you.

## Shape

```mermaid
flowchart LR
  callers[images, checkpoints, sleep] --> svc[ArtifactService]
  svc --> rows[(artifacts, tags, refs)]
  svc --> store[StorageBackend: xfs, zfs, apfs]
  rows --> seal[seal reconciler]
  rows --> ret[retention reconciler]
  sets[ArtifactSets: publish, fetch] --> svc
  sets --> repo[peer layout or registry]
```

## Contracts

```ts
const checkpoint = await artifacts.createArtifact({
  kind: 'checkpoint',
  origin: { impId },
  source: { kind: 'imp-disk', impId },
  tag: { scope: { imp: impId }, name: 'before-upgrade' },
  holder: `imp:${impId}`, // every checkpoint is held by its imp until the imp is destroyed
});
// → { id: 'cp-0193…', kind: 'checkpoint', digest: null, state: 'ready', … }  the seal fills digest next

await artifacts.releaseArtifact(checkpoint.id, {
  tag: { scope: { imp: impId }, name: 'before-upgrade' },
});
// the label is gone; the imp's holder still keeps the checkpoint
```

```ts
// vm/storage. The one entry point for every caller. holdArtifact and releaseArtifact take an
// optional transaction, so a caller commits its own row and its holds together. createArtifact
// runs a durable operation that commits on its own, so it takes none: the request's tag or holder
// keeps the new artifact until the caller commits its own row and holds.
interface ArtifactService {
  readonly createArtifact: (request: CreateArtifactRequest) => Promise<CreateArtifactResult>; // `created` with the artifact, or `refused`; returns once the row is committed
  readonly holdArtifact: (id: string, by: Hold, trx?: Transaction) => Promise<void>; // refused with ARTIFACT_REMOVING
  readonly releaseArtifact: (id: string, by: Hold, trx?: Transaction) => Promise<void>; // idempotent; never removes files
  readonly readTagged: (tag: Tag) => Promise<Artifact | undefined>;
  readonly waitForSeals: (ids: readonly string[], signal: AbortSignal) => Promise<Artifact[]>; // starts any seal not yet run
}

type Hold = { readonly holder: ArtifactHolder } | { readonly tag: Tag };

interface CreateArtifactRequest {
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;
  readonly parentId?: string; // lineage on this host; a sleep sets none
  readonly source:
    | { readonly kind: 'imp-disk'; readonly impId: string } // the caller holds the guest's freeze
    | { readonly kind: 'tar'; readonly path: string } // an image's root filesystem
    | { readonly kind: 'files'; readonly parts: Readonly<Partial<Record<PartName, string>>> }; // one file for each part the kind has
  readonly meta?: JsonValue; // stored and published as given; MemoryIdentity from vm-runtime.md for memory
  readonly tag?: Tag; // fails when the tag names another artifact, except a moving tag
  readonly holder?: ArtifactHolder;
}

// `move-disk` is the disk of a stopped imp that a move sends. It has a kind of its own, so no list of
// an imp's checkpoints shows it. `system-drive` is the guest's system drive that a warm move sends to
// a host that lacks it: one `disk` part, whose meta holds the drive's SHA-256. `checkpoint-history`
// is an imp's checkpoints that a move sends: one delta part per checkpoint, oldest first.
type ArtifactKind =
  | 'image'
  | 'template'
  | 'checkpoint'
  | 'sleep'
  | 'boot-template'
  | 'move-disk'
  | 'system-drive'
  | 'checkpoint-history';
type PartName = 'disk' | 'vmstate' | 'mem' | 'zfs-stream' | `delta-${number}`;

interface Artifact {
  readonly id: string; // a UUIDv7 with the kind's prefix, unique across hosts; migrated IDs carry over
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null; // where it came from; the imp doesn't own it
  readonly parentId: string | null; // lineage on this host; a manifest carries the parent's digest
  readonly digest: string | null; // the OCI manifest digest; null until sealed
  readonly sealError: string | null; // the last failed seal; the seal retries
  readonly sourceDigest: string | null; // a registry's digest or a build hash; never the identity
  readonly state: 'ready' | 'removing';
  readonly parts: readonly PartName[];
  readonly meta: JsonValue | null;
  readonly sizeBytes: number;
  readonly createdAt: Date;
  readonly lastUsedAt: Date; // image eviction reads it
}

interface Tag {
  readonly scope: 'images' | 'boot' | { readonly imp: string }; // an imp scope holds its checkpoint labels and 'sleep'
  readonly name: string; // 'sleep' is reserved; a checkpoint label can't take it
}

type ArtifactHolder =
  | `imp:${string}` // an imp made it, boots from it, wakes from it, or has a disk cloned from it
  | `artifact:${string}` // a backend dependency, such as a ZFS clone on its parent's snapshot
  | `pin:${string}` // a user's pin, by the pinning principal's subject; migrated pins use `pin:migrated`
  | `operation:${string}` // a running durable operation reads or writes it
  | `set:${string}`; // a set in flight, such as `set:move/<ticketId>`; its caller drops it
```

```ts
// vm/storage. A backend stores finished files by storage key. It never runs mkfs or sets owners.
interface StorageBackend {
  readonly kind: 'xfs' | 'zfs' | 'apfs';
  readonly captureDisk: (key: StorageKey, impId: string) => Promise<CapturedDisk>;
  readonly importDisk: (key: StorageKey, path: string) => Promise<CapturedDisk>; // a finished ext4 image
  readonly openPart: (key: StorageKey, part: PartName) => Promise<string>; // the path of the part's file
  readonly writePart: (
    key: StorageKey,
    part: PartName,
    body: ReadableStream<Uint8Array>,
  ) => Promise<void>;
  readonly cloneMemory: (from: StorageKey, to: StorageKey) => Promise<void>; // a reflink or clonefile
  readonly removeArtifact: (key: StorageKey) => Promise<void>; // idempotent
  readonly sweep: (live: LiveStorage) => Promise<SweepResult>; // removes what no row and no running operation names
  readonly readUsage: () => Promise<StorageUsage>;
  // Imp disks, which aren't artifacts, stay on the same backend because a disk is cloned from an
  // artifact and an artifact is captured from a disk.
  readonly createImpDisk: (impId: string, from: StorageKey | null) => Promise<CapturedDisk>;
  readonly removeImpDisk: (impId: string) => Promise<void>; // moves out a held checkpoint first
  readonly restoreImpDisk: (impId: string, from: StorageKey) => Promise<void>; // the caller stops the guest first
}

// Unique per artifact. The artifact's ID for a new artifact; for a migrated one, the image's digest,
// or `<impId>/<checkpointId>` for a checkpoint.
type StorageKey = string;

interface CapturedDisk {
  readonly sizeBytes: number;
  readonly dependsOn: readonly StorageKey[]; // what this one can't outlive; ZFS names its origin
}
```

### The OCI layout

An artifact is one OCI image manifest:

- `artifactType` is `application/vnd.impz.<kind>.v1`.
- The config blob, `application/vnd.impz.artifact.config.v1+json`, holds the artifact's kind, its
  parts, its parent's digest and its `meta`, in JSON canonical form (RFC 8785).
- Each part is one uncompressed layer of the part's bytes, of type
  `application/vnd.impz.part.<part>.v1`, except a `delta-<n>` part, as the history bullet below
  says. A `disk` part is the raw ext4 image on every backend, so the same disk gets the same digest
  on XFS, ZFS and APFS.
- A published `move-disk` carries exactly one of a `disk` part or a `zfs-stream` part. A
  `zfs-stream` part, `application/vnd.impz.part.zfs-stream.v1`, is one full `zfs send` of the
  move-disk's `@base`, with no flags. Its digest is the SHA-256 of the stream, and its size the
  stream's exact length. Only a move between two ZFS hosts publishes it, as
  [Moves](./moves.md#opening-a-move-over-a-set) says. The stream form is a manifest of its own, so
  its digest differs from the `disk` form's.
- Each `delta-<n>` part of a `checkpoint-history` is a layer of the one type
  `application/vnd.impz.part.disk-delta.v1`. A delta is a run of little-endian records, each an
  offset (u64), a length (u32) and a kind (u8): data, followed by its bytes, or zero, which punches
  a hole. Offsets and lengths are 4 KiB aligned, and a length runs from 4 KiB to 1 MiB. The records
  rise strictly, never overlap, and end within the checkpoint's disk length. A history has no
  parent.
- The sender writes each record on 16 KiB bounds, with a length a multiple of 16 KiB, except a
  record that ends at the disk's end. It sends a 16 KiB block that changed in part, or turned to
  zeros in part, whole as data. A replay onto ZFS, whose disks keep 16 KiB records, then replaces
  whole records, so it allocates no more than the delta's length while the earlier checkpoint keeps
  the old records. The receiver accepts any record on 4 KiB bounds.

The manifest holds no ID, no time and no retention, so the same bytes get the same digest on any
host.

A set is one OCI image index. Its annotations carry each artifact's ID, its tags, and the caller's
own annotations.

```ts
// imp-ops/artifact-sets. Above vm/storage, so ArtifactService never imports it.
interface ArtifactSets {
  readonly publishSet: (request: PublishRequest) => Promise<SetDescriptor>;
  readonly fetchSet: (request: FetchRequest) => Promise<readonly Artifact[]>;
}

interface PublishRequest {
  readonly name: string; // the index's tag, such as `move/<ticketId>`
  readonly repository: ArtifactRepository;
  readonly artifactIds: readonly string[]; // parents are added
  // Held on every artifact of the set, parents included, from before the first upload until the
  // caller drops it with `ArtifactService`, so a set stays while its receiver fetches it. Publish
  // never drops it, whether it succeeds or fails.
  readonly holder: ArtifactHolder;
  readonly annotations: Readonly<Record<string, string>>;
}

interface ArtifactRepository {
  readonly kind: 'peer' | 'registry';
  readonly hasBlob: (digest: string) => Promise<boolean>;
  readonly putBlob: (digest: string, body: ReadableStream<Uint8Array>) => Promise<void>;
  readonly openBlob: (digest: string) => Promise<ReadableStream<Uint8Array>>;
  readonly putIndex: (name: string, index: OciIndex, holder: ArtifactHolder) => Promise<void>; // written last: its presence is the commit
  readonly readIndex: (name: string) => Promise<OciIndex | undefined>;
}
```

- `peer` reads another host's store as an OCI layout over two signed GET routes of the move, as
  [identity](./identity.md#host-trust) says. A publish to `peer` uploads nothing: the host records
  the set's index in its own `set_indexes` table, and the receiver reads the index and each blob
  from the sender. Two hosts need no registry. A host never writes to a peer.
- `registry` is any OCI registry, such as zot on S3. The fleet shares images and templates through
  it.
- The Go helper `oci-fetch` does the OCI work through oras-go, and impd drives it.

## Constraints

### Creation and sealing

- Create stages the files under a name that carries its operation's ID, then commits the row, its
  tag or holder, and nothing else unsealed in one transaction. `createArtifact` returns after that
  commit.
- A restart that finds create's commit step running finds no row, because the commit's transaction
  also ends the step. The step runs again, and its rename finds the files already moved. A restart
  in the capture step of an `imp-disk` create fails the step, and its undo drops the staged files: a
  rerun would capture a later disk with no freeze held.
- The files of an artifact never change after its row is committed. A diff sleep clones the previous
  memory file into a new artifact with `cloneMemory`, then writes the dirty pages.
- The seal is a reconciler over unsealed rows. It hashes each part and writes the manifest digest,
  and seals any unsealed parent first in the same pass. It runs one at a time, in a child process at
  idle I/O priority, so it never slows a wake.
- A failed seal records `sealError` and retries with backoff. `waitForSeals` rejects once a seal has
  failed 3 times.
- The seal reconciler skips a migrated artifact until something waits for its digest.

### References and retention

- An artifact with a tag or any holder is never removed.
- A seal stores the digest and size of each part of an artifact, and the digest of its config
  document, in `part_digests`, beside the manifest digest, and a publish or a fetch fills them in
  for a row that has none. A read of a part, a manifest or a config never hashes it.
- A publish to `peer` writes the set's index to `set_indexes` under the request's `holder`.
  `releaseSet(name)` drops that row and the holder's hold on each artifact that the index names, in
  one transaction, and is the only call that does. A holder that holds other artifacts keeps those
  holds, and so does another set with the same holder that names the same artifact. A publish under
  a name that has an index drops the old holder's hold the same way. Dropping the holder of one
  artifact with `ArtifactService` leaves the index, and a read of that artifact's blobs gets a
  signed `404` only once retention has marked the artifact `removing`, which it does when no tag and
  no hold is left.
- The retention reconciler marks a row `removing` in the same transaction that finds no tag and no
  holder, then removes its files.
- A child drops its `artifact:` hold on its parent only after its own files are gone.
- A durable operation drops its `operation:` holders when it ends, by success, undo or failure,
  except that a create that a caller waits on keeps its holder until the service has read the
  committed row. At startup, impd drops every `operation:` holder whose operation isn't running.
- A `set:` holder outlives the publish that wrote it, and startup leaves it. Its caller drops it
  when the set is done with: the receiver has fetched it, the move was aborted, or the ticket has
  expired.
- Until the caller drops it, an index never exists without its `set:` holder. A publish writes the
  holder on every artifact of the set before it uploads a blob, and never drops it, by success, undo
  or failure. A publish that fails may leave the holder with no index, until the caller drops it at
  the end of the set's life.
- Destroying an imp drops every tag in its scope and every `imp:` holder it has, so its checkpoints
  go too, except those a user pinned.
- A sleep moves the imp's `sleep` tag to the new sleep artifact. A wake holds its sleep artifact
  with an `imp:` holder until the next sleep commits. impd removes a sleep artifact that has lost
  its `sleep` tag and has no holder on the next retention pass.
- A memory fork commits a `sleep` artifact for the new imp with `origin` set to the source imp and
  the `sleep` tag in the new imp's scope. Its `meta` holds the fork's machine ID and the path of the
  source's disk, which its first wake reads.
- Image re-add makes a new artifact and moves the image's name tag to it, so an image's ID changes
  on re-add. The CLI and the API address images by name.
- Above the high-water mark, image eviction drops the name tag of the `image` artifact with no
  holder and the oldest `lastUsedAt`. After the retention reconciler removes that artifact, eviction
  reads usage again, and repeats until usage is under the mark.

### Fetch

- A fetch takes every part that the artifact's kind has: `disk` for an `image`, `template`,
  `checkpoint`, `move-disk` or `system-drive`, `vmstate` and `mem` for a `sleep` or `boot-template`,
  and `delta-0` up to one less than its layer count for a `checkpoint-history`. It refuses a set
  whose artifact has other parts with `SET_INVALID`. A fetch for a `zfs-stream` move ticket instead
  takes the `move-disk`'s one `zfs-stream` part. Every other fetch refuses a set that carries a
  `zfs-stream` part, before `zfs recv` sees a byte.
- It writes `mem` and `disk` sparse: it seeks over each all-zero page, and hashes every byte. The
  size it records is the bytes allocated. A publish still sends every byte, because an OCI layer has
  no holes.
- A fetch writes each blob to staging and checks its digest as it writes. It refuses a set whose
  artifacts name a parent digest that is neither in the set nor stored here.
- It commits the artifacts, their tags and their holders in one transaction, after every blob has
  passed.
- A fetch keeps each artifact's ID. It refuses an ID that exists here with another digest, and seals
  a local artifact first to compare.
- A failed or cut fetch leaves no row. The undo of its `stage` step and the sweep remove its
  staging.

### Storage

- `sweep` never touches a staging name that a running operation holds.
- A ZFS fork from a live disk keeps its `@fork-<uuid>` snapshot as a backend dependency outside the
  artifact tables, as today.
- The public API's image and checkpoint shapes stay the same, read from the artifact tables. The
  change log logs the artifact tables, with the same events as today.

### Durable operations

- Create, remove, publish, fetch and gc are durable operations, as are the vm runtime's boot, wake
  and sleep. Build the others on the conventions of whichever of them lands first.
- Every step other than create's capture reruns safely.

## Migration

| Today                                               | Becomes                                                         |
| --------------------------------------------------- | --------------------------------------------------------------- |
| `images` rows that share a digest                   | one `image` artifact, with every row's name as a tag            |
| `images.name`, each `image_aliases` entry           | a tag in scope `images`                                         |
| `images.digest`, `received_digest`                  | the storage key, and `sourceDigest`                             |
| `images.ref`, `source`, `source_imp`                | `meta`, and `origin` for `source_imp`                           |
| `images.pinned`                                     | a `pin:migrated` holder                                         |
| `images.last_used_at`                               | `lastUsedAt`                                                    |
| `image_removals`                                    | the `removing` state                                            |
| an image the template service lists                 | a `template` artifact                                           |
| a `checkpoints` row                                 | a `checkpoint` artifact with an `imp:` holder for its imp       |
| `checkpoints.label`                                 | a tag in the imp's scope                                        |
| `imps.image_id`                                     | an `imp:` holder on the image, where the backend clones from it |
| an imp disk cloned from a checkpoint's ZFS snapshot | an `imp:` holder on the checkpoint                              |

- The migration keeps the old tables, unread, for one release.
- Every caller that writes images or checkpoints today moves onto `ArtifactService` in the same
  part.
- Sleep snapshots and boot templates are artifacts of kind `sleep` and `boot-template`.
- Each old `StorageBackend` method stays until its last caller moves. The move and backup methods go
  when moves use sets.
- The `tar` source used the tree writer until the `mke2fs -d` writer replaced it, in its own part.

### The `mke2fs -d` writer

- An image's root filesystem is written with `mke2fs -d <tar>` from e2fsprogs 1.47.1 or later, built
  with libarchive. It takes owners, modes and extended attributes from the tar headers, so impd
  never unpacks a tree as root and needs no `CAP_SETFCAP`.
- The same writer runs on Linux and on macOS, as [APFS storage](./macos/apfs-storage.md) says.

## Decisions

- **An ID at once, a digest from a background seal.** Checkpoints and sleeps take no longer than
  now, and everything that leaves the host is named by its content.
- **One set of references tables for every reason to keep an artifact.** Pins, imp holds, backend
  dependencies and running operations share one check, so retention can't remove anything held.
- **Sets in the OCI layout, with a registry for the fleet.** A move becomes a publish and a fetch
  once a move publishes to `peer`. The bench under Open questions shows that a `peer` fetch holds no
  part in memory.
- **Backups stay on restic.** OCI deduplicates whole blobs only, so a backup to a registry would
  upload a whole disk for each changed block, and a registry doesn't encrypt.
- **`mke2fs -d` from a tar.** It writes the same journaled ext4 as today with no root, and drops a
  privilege from impd on Linux.

## Builder decides

- The table layout and the migration's SQL, within the table above.
- The per-imp count and byte budgets for checkpoints.
- How a pinned checkpoint leaves its imp's directory on XFS, or keeps its dataset on ZFS, when the
  imp is destroyed.
- How the seal reads a ZFS disk's bytes.

## Out of scope

- Lazy disks, and chunks smaller than a part.
- Pulling an imp's disk from a registry on another host while the imp runs.

## Code placement

```text
packages/daemon/src/vm/storage/              ArtifactService, StorageBackend and its xfs, zfs and apfs adapters
packages/daemon/src/imp-ops/artifact-sets/   ArtifactSets, ArtifactRepository
host/oci-fetch/                              OCI layout and registry reads and writes, through oras-go
```

## Chaos and explain

- Kill rounds during create, seal, remove, publish and fetch. After each restart, every tagged or
  held artifact still has its files, and no file exists that no row and no running operation names.
- `explain` lists an imp's checkpoints with their pins and digests, and what destroying the imp
  deletes and keeps.

## Open questions

- **How do multi-GiB parts upload through oras-go?** A test on one real memory file and one disk
  settles it. Until then, `registry` ships behind a setting. `peer` has no upload: the bench
  `packages/daemon/bench/measure-peer-fetch.ts` moved 2 GiB of random bytes between two test impds
  over the sender's API server in 3.4 s, 3.9 s and 2.7 s. The sender's peak resident memory was 189
  MiB in each run, and the receiver's 316 to 420 MiB. 32 GiB took 164 s, 161 s and 153 s, about 214
  MB/s, with the sender at 177 to 181 MiB and the receiver at 381 to 435 MiB. With the garbage
  collector forced every 3 s, the receiver held 144 to 175 MiB through a whole 16 GiB fetch, so the
  fetch holds no part in memory. [Moves](./moves.md) keep the move stream until a move publishes to
  `peer`.
- **How do backups leave restic?** A registry could hold backups as chunked, encrypted OCI layers.
  That needs its own design. Until then, backups stay on restic.
- **Does e2fsprogs build with libarchive on macOS?** A build on the Mac CI runner settles it. Until
  then, the macOS writer is unproven.
