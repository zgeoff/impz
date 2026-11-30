# Artifacts

- **Status:** draft

Images, templates, checkpoints, sleep snapshots and boot templates become one record, the artifact.
An artifact gets a stable ID when it is created, and a background seal records its content digest
after, so a sleep or a checkpoint takes no longer than it does now. One table of references decides
what impd keeps, and nothing with a tag or a holder is ever removed. Moves and the fleet's image
sharing publish a set of artifacts in the OCI layout to a peer or a registry, and the other side
fetches it. Backups stay on restic.

## Shape

```mermaid
flowchart LR
  callers[images, checkpoints, sleep] --> svc[ArtifactService]
  svc --> rows[(artifacts, tags, refs)]
  svc --> store[StorageBackend: xfs, zfs, apfs]
  svc --> seal[seal operation]
  svc --> pub[publish and fetch sets]
  pub --> repo[peer layout or registry]
```

## Contracts

```ts
const checkpoint = await artifacts.createArtifact({
  kind: 'checkpoint',
  origin: { impId },
  source: { kind: 'imp-disk', impId },
  tag: { scope: { imp: impId }, name: 'before-upgrade' },
});
// → { id: 'cp-7q2…', kind: 'checkpoint', digest: null, state: 'ready', … }  the seal fills digest next

await artifacts.releaseArtifact(checkpoint.id, {
  tag: { scope: { imp: impId }, name: 'before-upgrade' },
});
// the tag is gone; the retention reconciler removes the files once nothing holds them
```

```ts
// vm/storage. The one entry point for every caller.
interface ArtifactService {
  readonly createArtifact: (request: CreateArtifactRequest) => Promise<Artifact>; // returns once the row is committed
  readonly holdArtifact: (
    id: string,
    by: { holder: ArtifactHolder } | { tag: Tag },
  ) => Promise<void>; // refused while removing
  readonly releaseArtifact: (
    id: string,
    by: { holder: ArtifactHolder } | { tag: Tag },
  ) => Promise<void>; // idempotent; never removes files
  readonly readTagged: (tag: Tag) => Promise<Artifact | undefined>;
  readonly waitForSeals: (ids: readonly string[], signal: AbortSignal) => Promise<Artifact[]>; // parents too
  readonly publishSet: (request: PublishRequest) => Promise<SetDescriptor>;
  readonly fetchSet: (request: FetchRequest) => Promise<readonly Artifact[]>;
}

interface CreateArtifactRequest {
  readonly kind: ArtifactKind;
  readonly origin: { readonly impId: string } | null;
  readonly parentId?: string; // a diff sleep's previous sleep
  readonly source:
    | { readonly kind: 'imp-disk'; readonly impId: string } // the caller holds the guest's freeze
    | { readonly kind: 'tar'; readonly path: string } // an image's root filesystem, written with mke2fs -d
    | { readonly kind: 'files'; readonly parts: Readonly<Partial<Record<PartName, string>>> }; // memory, config
  readonly meta?: JsonValue; // stored and published as given; the vm runtime's MemoryIdentity for memory
  readonly tag?: Tag;
  readonly holder?: ArtifactHolder;
}

type ArtifactKind = 'image' | 'template' | 'checkpoint' | 'sleep' | 'boot-template';
type PartName = 'disk' | 'config' | 'vmstate' | 'mem';

interface Artifact {
  readonly id: string; // existing image and checkpoint IDs carry over; new ones keep their kind's prefix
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
}

interface Tag {
  readonly scope: 'images' | 'boot' | { readonly imp: string }; // an imp scope holds its checkpoint labels and 'sleep'
  readonly name: string;
}

type ArtifactHolder =
  | `imp:${string}` // an imp boots from it, wakes from it, or has a disk cloned from it
  | `artifact:${string}` // a backend dependency, such as a ZFS clone on its parent's snapshot
  | `pin:${string}` // a user's pin, by the pinning principal's subject
  | `operation:${string}`; // a running operation reads or writes it
```

```ts
// vm/storage. A backend stores finished files by storage key. It never runs mkfs or sets owners.
interface StorageBackend {
  readonly kind: 'xfs' | 'zfs' | 'apfs';
  readonly captureDisk: (key: StorageKey, impId: string) => Promise<CapturedDisk>;
  readonly importDisk: (key: StorageKey, path: string) => Promise<CapturedDisk>; // a finished ext4 image
  readonly openPart: (key: StorageKey, part: PartName) => Promise<ReadableStream<Uint8Array>>;
  readonly writePart: (
    key: StorageKey,
    part: PartName,
    body: ReadableStream<Uint8Array>,
  ) => Promise<void>;
  readonly cloneMemory: (from: StorageKey, to: StorageKey) => Promise<void>; // a reflink or clonefile
  readonly removeArtifact: (key: StorageKey) => Promise<void>; // idempotent
  readonly createImpDisk: (impId: string, from: StorageKey | null) => Promise<CapturedDisk>;
  readonly removeImpDisk: (impId: string) => Promise<void>;
  readonly restoreImpDisk: (impId: string, from: StorageKey) => Promise<void>; // the caller stops the guest first
  readonly sweep: (live: LiveStorage) => Promise<SweepResult>; // removes what no row and no running operation names
  readonly readUsage: () => Promise<StorageUsage>;
}

type StorageKey = string; // the artifact's ID for new artifacts; the old key for migrated ones

interface CapturedDisk {
  readonly sizeBytes: number;
  readonly dependsOn: readonly StorageKey[]; // what this one can't outlive; ZFS names its origin
}
```

### The OCI layout

An artifact is one OCI image manifest:

- `artifactType` is `application/vnd.impz.<kind>.v1`.
- The config blob is JSON with sorted keys and no whitespace. It holds the artifact's kind, its
  parts, the parent's digest and its `meta`.
- Each part is one uncompressed layer blob of the part's bytes. A `disk` part is the raw ext4 image
  on every backend, so the same disk gets the same digest on XFS, ZFS and APFS.

The manifest holds no ID, no time and no retention, so the same bytes get the same digest on any
host.

A set is one OCI image index. Its annotations carry each artifact's ID, its tags, and the caller's
`annotations`, such as the moved imp's row.

```ts
// imp-ops/artifact-sets
interface PublishRequest {
  readonly name: string; // the index's tag, such as `move/<ticketId>`
  readonly repository: ArtifactRepository;
  readonly artifactIds: readonly string[]; // parents are added
  readonly annotations: Readonly<Record<string, string>>;
}

interface ArtifactRepository {
  readonly kind: 'peer' | 'registry';
  readonly hasBlob: (digest: string) => Promise<boolean>;
  readonly putBlob: (digest: string, body: ReadableStream<Uint8Array>) => Promise<void>;
  readonly openBlob: (digest: string) => Promise<ReadableStream<Uint8Array>>;
  readonly putIndex: (name: string, index: OciIndex) => Promise<void>; // written last: its presence is the commit
  readonly readIndex: (name: string) => Promise<OciIndex | undefined>;
}
```

- `peer` reads another host's store as an OCI layout over the move routes, with each request signed
  as [identity](./identity.md#host-trust) says. Two hosts need no registry.
- `registry` is any OCI registry, such as zot on S3. The fleet shares images and templates through
  it.
- The Go helper `oci-fetch` does the OCI work through oras-go, and impd drives it.

## Constraints

### Creation and sealing

- Create stages the files under a name that carries its operation's ID, then commits the row, its
  tag or holder, and its seal job in one transaction. `createArtifact` returns after that commit.
- After a restart, create's last step checks for the row. When the row exists, the step is done.
  When it doesn't, the capture step fails, and its undo drops the staged files: a rerun would
  capture a later disk with no freeze held.
- The files of an artifact never change after its row is committed. A diff sleep clones the previous
  memory file into a new artifact with `cloneMemory`, then writes the dirty pages.
- The seal hashes each part, waits for the parent's seal, and writes the manifest digest. It runs
  one at a time, at idle I/O priority, so it never slows a wake.
- A failed seal records `sealError` and retries with backoff. `waitForSeals` rejects once a seal has
  failed 3 times.
- A migrated artifact stays unsealed until a publish needs its digest.

### References and retention

- An artifact with a tag or any holder is never removed.
- The retention reconciler marks a row `removing` in the same transaction that finds no tag and no
  holder, then removes its files. `holdArtifact` refuses a row that is `removing`.
- A child drops its `artifact:` hold on its parent only after its own files are gone.
- Destroying an imp drops every tag in its scope and every `imp:` holder it has, so its checkpoints
  go too, except those a user pinned.
- A sleep moves the imp's `sleep` tag to the new sleep artifact. A wake holds its sleep artifact
  with an `imp:` holder until the next sleep commits. An unheld sleep artifact is removed at once.
- Image eviction is a retention rule over `image` artifacts with no holder, by `last_used_at`
  against the high-water mark, and uses the same removal path.

### Moves

A move runs in phases. The receiver's ticket records the phase, and the sender is the authority on
whether the imp moved.

1. **`open`:** the sender stops the imp, sets it to `moving`, and publishes its set to its own
   store. An imp in `moving` doesn't run.
2. **`fetched`:** the receiver fetches the set, writes the imp's row as `arriving`, and doesn't run
   it.
3. **`accepted`:** the receiver sends a signed accept. The sender records the imp as `moved`, keeps
   its files, and answers with a signed commit.
4. **`committed`:** the receiver makes the imp runnable, then tells the sender, which drops its
   copy.

- After a restart in `fetched` or `accepted`, the receiver asks the sender. When the sender recorded
  `moved` for this ticket, the receiver commits. Otherwise it drops its copy, and the sender's imp
  leaves `moving`.
- The sender keeps its files until the receiver confirms `committed`, and asks again after a
  restart.
- The imp runs on at most one host at any time.

### Fetch

- A fetch writes each blob to staging and checks its digest as it writes. It commits the artifacts,
  their tags and their holders in one transaction, after every blob has passed.
- A fetch keeps each artifact's ID. It refuses an ID that exists here with another digest, and waits
  for a local seal before it compares.
- A failed or cut fetch leaves no row. The sweep removes its staging.

### Storage

- `sweep` never touches a staging name that a running operation holds.
- An image's root filesystem is written with `mke2fs -d <tar>` from e2fsprogs 1.47.1 or later, built
  with libarchive. It takes owners, modes and extended attributes from the tar headers, so impd
  never unpacks a tree as root and needs no `CAP_SETFCAP`.
- The same writer runs on Linux and macOS.

### Durable operations

- Create, seal, remove, publish, fetch and gc are durable operations. They are impd's first, so they
  set the conventions the others follow.
- Every step other than create's capture reruns safely.

## Migration

| Today                                     | Becomes                                                           |
| ----------------------------------------- | ----------------------------------------------------------------- |
| an `images` row                           | an `image` artifact; its storage key stays `images.digest`        |
| `images.name`, each `image_aliases` entry | a tag in scope `images`                                           |
| `images.digest`, `received_digest`        | `sourceDigest`                                                    |
| `images.ref`, `source`, `source_imp`      | `meta`, and `origin` for `source_imp`                             |
| `images.pinned`                           | a `pin:` holder                                                   |
| `images.last_used_at`                     | a column on the artifact row, which eviction reads                |
| `image_removals`                          | the `removing` state                                              |
| a template stored as an image             | a `template` artifact                                             |
| a `checkpoints` row                       | a `checkpoint` artifact; its storage key stays the checkpoint key |
| `checkpoints.label`                       | a tag in the imp's scope                                          |
| `imps.image_id`                           | an `imp:` holder on the image                                     |
| a fork's disk on a ZFS snapshot           | an `imp:` holder on the checkpoint                                |

- The migration keeps the old tables, unread, for one release.
- Sleep snapshots and boot templates join the tables when the vm runtime moves memory onto
  artifacts. Until then, `sweep` leaves `snapshotDir` and `vm/templates` alone.
- Each old `StorageBackend` method stays until its last caller moves. The move and backup methods go
  when moves use sets.

## Decisions

- **An ID at once, a digest from a background seal.** Sleeps and checkpoints take no longer than
  now, and everything that leaves the host is named by its content.
- **One references table for every reason to keep an artifact.** Pins, imp holds, backend
  dependencies and running operations share one check, so retention can't remove anything held.
- **Sets in the OCI layout, with a registry for the fleet.** A move is a publish and a fetch, and
  the move stream goes once `peer` works.
- **Backups stay on restic.** OCI deduplicates whole blobs only, so a backup to a registry would
  upload a whole disk for each changed block, and a registry doesn't encrypt.
- **`mke2fs -d` from a tar.** It writes the same journaled ext4 as today with no root, and drops a
  privilege from impd on Linux.

## Builder decides

- The table layout and the migration's SQL, within the table above.
- The per-imp count and byte budgets for checkpoints.
- How a ZFS checkpoint that outlives its imp's disk keeps the dataset, as long as an `artifact:`
  holder keeps it.
- The error codes for a hold refused because the artifact is being removed.

## Out of scope

- Lazy disks, and chunks smaller than a part.
- Pulling an imp's disk from a registry on another host while the imp runs.

## Code placement

```text
packages/daemon/src/vm/storage/     ArtifactService, StorageBackend and its xfs, zfs and apfs adapters
packages/daemon/src/imp-ops/artifact-sets/   publish, fetch, ArtifactRepository, the move phases
host/oci-fetch/                     OCI layout and registry reads and writes, through oras-go
```

## Chaos and explain

- Kill rounds during create, seal, remove, publish and fetch. After each restart, every tagged or
  held artifact still has its files, and no file exists that no row and no running operation names.
- Kill rounds at each move phase, on either side, with the last reply dropped. After each restart,
  the imp runs on at most one host, and one host still has its files.
- `explain` lists an imp's checkpoints with their pins and digests, and what destroying the imp
  deletes and keeps.

## Open questions

- **How do multi-GiB parts upload through oras-go?** A test on one real memory file and one disk
  settles it. Until then, the move stream stays, and `peer` and `registry` ship behind a setting.
- **How do backups leave restic?** Chunked, encrypted OCI layers would let a registry hold backups.
  That needs its own design. Until then, backups stay on restic.
- **Does the Mac build of e2fsprogs read tarballs?** A build on the Mac CI runner settles it. impd
  ships its own e2fsprogs on macOS.
