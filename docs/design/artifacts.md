# Artifacts

- **Status:** draft

Images, templates, checkpoints, sleep snapshots and boot templates become one noun, the artifact. An
artifact gets a stable ID when it is created, and a background seal records its content digest
straight after, so a sleep or a checkpoint is no slower than today. One table of references decides
what impd keeps, and nothing with a reference is ever removed. Moves and backups publish a set of
artifacts in the OCI image layout, and the other side fetches it, so any OCI registry can later
serve as the fleet's repository.

## Shape

```mermaid
flowchart LR
  callers[images, checkpoints, sleep] --> svc[ArtifactService]
  svc --> rows[(artifacts, tags, refs)]
  svc --> store[StorageBackend: xfs, zfs, apfs]
  svc --> seal[seal operation]
  pub[publish set] --> repo[OCI layout or registry]
  repo --> fetch[fetch set on the target]
```

## Contracts

```ts
const checkpoint = await artifacts.createArtifact({
  kind: 'checkpoint',
  retention: 'named',
  origin: { impId },
  source: { kind: 'imp-disk', impId },
  tag: { scope: impId, name: 'before-upgrade' },
});
// → { id: 'cp-7q2…', kind: 'checkpoint', digest: null, state: 'ready', … }  the seal fills digest next

await artifacts.publishSet({
  name: `move/${ticketId}`,
  repository: peerRepository,
  artifactIds,
  imp,
});
```

```ts
// vm/storage. The one entry point for every caller.
interface ArtifactService {
  readonly createArtifact: (request: CreateArtifactRequest) => Promise<Artifact>; // returns once the row exists
  readonly removeArtifact: (
    id: string,
    options: { untag?: Tag; unref?: ArtifactHolder },
  ) => Promise<void>;
  readonly addRef: (id: string, holder: ArtifactHolder) => Promise<void>; // refused while the row is removing
  readonly dropRef: (id: string, holder: ArtifactHolder) => Promise<void>;
  readonly readTagged: (tag: Tag) => Promise<Artifact | undefined>;
  readonly tagArtifact: (id: string, tag: Tag) => Promise<void>; // moves a name to another artifact
  readonly waitForSeals: (ids: readonly string[], signal: AbortSignal) => Promise<Artifact[]>; // parents too
  readonly publishSet: (request: PublishRequest) => Promise<SetDescriptor>;
  readonly fetchSet: (request: FetchRequest) => Promise<readonly Artifact[]>;
}

interface Artifact {
  readonly id: string; // existing image and checkpoint IDs carry over; new ones keep their kind's prefix
  readonly kind: 'image' | 'template' | 'checkpoint' | 'sleep' | 'boot-template';
  readonly retention: 'auto' | 'named' | null; // checkpoints only
  readonly origin: { readonly impId: string } | null; // where it came from; the imp doesn't own it
  readonly parentId: string | null; // lineage on this host; a manifest carries the parent's digest
  readonly digest: string | null; // the OCI manifest digest; null until sealed
  readonly sourceDigest: string | null; // a registry's digest or a build hash; never the identity
  readonly state: 'ready' | 'removing';
  readonly parts: readonly ('disk' | 'config' | 'vmstate' | 'mem')[];
  readonly sizeBytes: number;
  readonly createdAt: Date;
}

interface Tag {
  readonly scope: string; // '' for image names, an imp ID for checkpoint labels and its sleep, 'boot' for boot templates
  readonly name: string;
}

type ArtifactHolder =
  | `imp:${string}` // an imp boots from it, sleeps in it, or wakes from it until its next sleep
  | `artifact:${string}` // a backend dependency, such as a ZFS clone on its parent's snapshot
  | `pin:${string}` // a user's pin
  | `operation:${string}`; // a running operation reads or writes it
```

```ts
// vm/storage. A backend stores finished files by artifact ID. It never runs mkfs or sets owners.
interface StorageBackend {
  readonly kind: 'xfs' | 'zfs' | 'apfs';
  readonly captureDisk: (artifactId: string, from: DiskCapture) => Promise<CapturedDisk>;
  readonly openPart: (artifactId: string, part: PartName) => Promise<ReadableStream<Uint8Array>>;
  readonly writePart: (
    artifactId: string,
    part: PartName,
    body: ReadableStream<Uint8Array>,
  ) => Promise<void>;
  readonly cloneMemory: (fromId: string, toId: string) => Promise<void>; // a reflink or clonefile
  readonly removeArtifact: (artifactId: string) => Promise<void>; // idempotent
  readonly createImpDisk: (impId: string, from: string | null) => Promise<CapturedDisk>; // from an artifact, or empty
  readonly removeImpDisk: (impId: string) => Promise<void>;
  readonly restoreImpDisk: (impId: string, artifactId: string) => Promise<void>;
  readonly sweep: (live: LiveStorage) => Promise<SweepResult>; // removes what no row and no running operation names
  readonly readUsage: () => Promise<StorageUsage>;
}

type DiskCapture =
  | { readonly kind: 'imp'; readonly impId: string } // a ZFS snapshot, a reflink or a clonefile
  | { readonly kind: 'file'; readonly path: string }; // a finished ext4 image

interface CapturedDisk {
  readonly sizeBytes: number;
  readonly dependsOn: readonly string[]; // artifact IDs this one can't outlive; ZFS names its origin
}
```

### The OCI layout

An artifact is one OCI image manifest:

- `artifactType` is `application/vnd.impz.<kind>.v1`.
- The config blob holds the artifact's kind, its retention, the parent's digest and, for memory, its
  `MemoryIdentity` from the [vm runtime](./vm-runtime.md#contracts).
- Each part is one layer blob.

The manifest holds no ID and no time, so the same bytes get the same digest on any host and any
backend.

A set is one OCI image index. Its annotations carry each artifact's ID and tags, the moved imp's
row, and the set's name. A backup's index also lists a blob that holds a copy of impd's database.

```ts
// imp-ops/artifact-sets
interface ArtifactRepository {
  readonly kind: 'layout' | 'peer' | 'registry'; // 'registry' comes with the fleet
  readonly hasBlob: (digest: string) => Promise<boolean>;
  readonly putBlob: (digest: string, body: ReadableStream<Uint8Array>) => Promise<void>;
  readonly openBlob: (digest: string) => Promise<ReadableStream<Uint8Array>>;
  readonly putIndex: (name: string, index: OciIndex) => Promise<void>; // written last: its presence is the commit
  readonly readIndex: (name: string) => Promise<OciIndex | undefined>;
}
```

- `layout` is an OCI image layout directory: a backup target, or this host's own store.
- `peer` reads another host's layout over the move routes, with each request signed as
  [identity](./identity.md#host-trust) says. Two hosts need no registry.
- The Go helper `oci-fetch` does the OCI work, through oras-go, and impd drives it.

## Constraints

### Creation and sealing

- `createArtifact` returns once the artifact's files exist and its row is committed. The same
  transaction queues its seal operation.
- The seal hashes each part, waits for the parent's seal, and writes the manifest digest. A publish
  waits for every seal in its set, parents included.
- The files of an artifact never change after its row is committed. A diff sleep clones the previous
  memory file into a new artifact with `cloneMemory`, then writes the dirty pages.
- A fetch keeps each artifact's ID. It refuses an ID that exists here with another digest.

### References and retention

- An artifact with a tag or any holder is never removed.
- A removal marks the row `removing` in the same transaction that finds no tag and no holder.
  `addRef` and `tagArtifact` refuse a row that is `removing`.
- A child drops its `artifact:` hold on its parent only after its own files are gone.
- `auto` checkpoints of an imp stay within the imp's count and byte budget. A retention reconciler
  queues the removal of the oldest unheld ones.
- `named` checkpoints stay until a user removes them. Removing an imp drops its holds, so its named
  checkpoints outlive it.
- Image eviction is a retention rule over `image` artifacts with no holder, and uses the same
  removal path.

### Storage

- `sweep` never touches a staging name that a running operation holds. Staging names carry the
  operation's ID.
- An image's root filesystem is written with `mke2fs -d <tar>` from e2fsprogs 1.47.4 or later. It
  takes owners, modes and extended attributes from the tar headers, so impd never unpacks a tree as
  root and needs no `CAP_SETFCAP`. The image's size and inode count come from the tar's listing.
- The same writer runs on Linux and macOS.

### Durable operations

- Create, seal, remove, publish, fetch and gc are durable operations.
- Create's capture step fails on a restart, and its undo drops the files: a rerun would capture a
  later disk with no freeze held.
- Every other step reruns safely.

## Decisions

- **An ID at once, a digest from a background seal.** Sleeps and checkpoints stay as fast as today,
  and everything that leaves the host is named by its content.
- **One references table for every reason to keep an artifact.** Pins, imp holds, backend
  dependencies and running operations share one check, so retention can't remove anything held.
- **Sets in the OCI layout.** A registry such as zot, with S3 storage, becomes the fleet's
  repository with no format of impd's own.
- **`mke2fs -d` from a tar.** It writes the same journaled ext4 as today with no root, and drops a
  privilege from impd on Linux.
- **The move stream and the restic layout go.** A move is a publish to a peer and a fetch, and a
  backup is a publish to a layout.

## Builder decides

- The table layout and the migration that copies `images`, `image_aliases`, `image_removals` and
  `checkpoints` into the three tables. Existing storage keys stay as they are until an artifact is
  rewritten.
- The per-imp retention defaults.
- How a ZFS checkpoint that outlives its imp keeps the imp's dataset, as long as the dataset is held
  through an `artifact:` row.

## Out of scope

- A registry for the fleet, and pulling from it on another host.
- Lazy disks, and chunks smaller than a part.

## Code placement

```text
packages/daemon/src/vm/storage/     ArtifactService, StorageBackend and its xfs, zfs and apfs adapters
packages/daemon/src/imp-ops/artifact-sets/   publish, fetch, ArtifactRepository
host/oci-fetch/                     OCI layout and registry reads and writes, through oras-go
```

## Chaos and explain

- Kill rounds during create, seal, remove, publish and fetch. After each restart, every pinned or
  referenced artifact still has its files, and no file exists that no row and no running operation
  names.
- `explain` lists an imp's checkpoints with their retention and digest, and what removing the imp
  deletes and keeps.

## Open questions

- **How do multi-GiB parts upload through oras-go?** A test on one real memory file and one disk
  settles it. Until then, the `layout` repository is the only one the build adds.
- **Does the Mac build of e2fsprogs read tarballs?** It needs libarchive. A build on the Mac CI
  runner settles it, and impd ships its own e2fsprogs there if Homebrew's lacks it.
