# Artifacts

An artifact is a set of stored files that impd keeps for as long as something refers to it. It has a
kind (`image`, `template`, `checkpoint`, `sleep`, `boot-template` or `move-disk`), an ID, and tags
and holders, each a reason for it to stay. impd removes an artifact only when no tag, no holder and
no child row names it.

Images, templates, checkpoints, sleeps, boot templates and move-disks are artifacts. An image name
is a name tag in the `images` scope, an alias is a second tag on the same artifact that records the
name it points at, and an imp's checkpoint label is a tag in the scope of that imp. An imp's `sleep`
tag, in the same scope, names the snapshot its next wake loads
([sleep and wake](../lifecycle/sleep-and-wake.md)). A boot template is a tag in the `boot` scope,
named by the template's key, and each imp restored from it holds it
([boot templates](../lifecycle/boot-templates.md)). The old `images`, `image_aliases`,
`image_removals` and `checkpoints` tables stay in the database, unread, for one release. Read the
[design](../../design/artifacts.md) for the full contracts.

A migrated artifact keeps its files where they were. Its storage key is the image's digest, or
`<imp ID>/<checkpoint ID>` for a checkpoint, `<imp ID>/sleep` for a sleep's memory,
`templates/<key>` for a boot template that an older impd built, and the backend finds the files at
the old place. A new artifact's storage key is its ID, and its files sit in `artifacts/<ID>/`.

## The tables

Four tables in impd's database hold the artifacts and the sets.

- `artifacts` has one row per artifact: its kind, the imp it came from, the parent it was made from,
  its storage key, its state, its parts and its size. `state` is `ready` or `removing`. `digest` is
  empty until the seal writes it, except on a row that a [fetch](#fetching) wrote. The storage key
  is unique. Four more columns belong to the [seal](#sealing): `seal_error`, `seal_failures`,
  `seal_retry_at` and `seal_deferred`. `part_digests` holds the sha256 and size of each part, and
  the digest of the config document, as JSON, written by the seal, a publish or a fetch, and is
  empty on a row sealed by an earlier impd.
- `artifact_tags` maps a scope and a name to one artifact. The scope is `images`, `boot`, or
  `imp:<id>` for the labels of one imp, so a scope and a name name one artifact at a time.
- `artifact_holders` has one row per pair of an artifact and a holder. A holder is `imp:<id>`,
  `artifact:<id>` for a child that needs its parent's files, `pin:<subject>`, `operation:<id>` for a
  running operation, or `set:<name>` for a set in flight, such as `set:move/<ticketId>`. Startup
  drops no `set:` holder: the caller that named it drops it when the set is done with.
- An imp whose disk is a ZFS clone of a checkpoint's snapshot also holds that checkpoint as
  `imp:<id>:disk`, besides the `imp:<id>` holder on its own checkpoints. Deleting the checkpoint
  drops only `imp:<id>`: the checkpoint leaves the list, and its files stay until the disk goes. A
  restore moves the disk hold to the new checkpoint, and destroying the imp drops both holders. At
  startup, impd asks the backend which checkpoint each disk was cloned from and records a hold for
  each.

- `set_indexes` has one row per set that this host published to `peer`: the set's name, its index as
  JSON, the index's digest, the holder and the time. A peer reads the set from this row.

The database refuses a row that breaks these shapes: a missing ID, a scope or a holder outside the
forms above, and `parts` or `meta` that is not JSON. A row that a tag or a holder names cannot be
deleted. An artifact keeps the ID of the imp it came from with no foreign key, because the artifact
outlives the imp.

## Storage keys

A new artifact's storage key is its ID: a UUIDv7 with a prefix for its kind (`img-`, `tpl-`, `cp-`,
`sl-`, `bt-`). Two artifacts with the same bytes never share files, so removing one never takes
bytes from the other. On XFS the files sit in `artifacts/<key>/` in the data directory. On ZFS they
sit in a dataset of that name under the `artifacts` dataset, mounted at the same path. The sweep of
orphaned storage lists that folder or dataset ([the sweep](./disk-space.md#the-sweep)).

The backend accepts five forms of key. A new artifact's key is one path segment of letters, digits
and hyphens. A migrated key is an image's digest, `<imp ID>/<checkpoint ID>`, `<imp ID>/sleep` for
the memory an older impd left in the imp's snapshot folder, or `templates/<key>` for a boot template
an older impd built. Each part of a key, split at the `/`, must be one path segment with no `..`.
Each backend call refuses any other key before it touches a path, because removal deletes whatever
the path resolves to, and a damaged row must never point it outside the folder that holds the files.

A sleep writes into a staging folder, `<imp ID>/new-<operation ID>`, inside the imp's snapshot
folder on XFS and its `mem` folder on ZFS, because the jail sees only the imp's own folders. The
service's `commitStaged` call makes that folder a new artifact by a rename, or on ZFS by a clone
into a new dataset, and writes the row, the tag and the holders in one transaction. It is idempotent
per operation, because the commit step reruns after a cut. The rename on XFS and the copies on ZFS
reach the disk before the call returns, so a power loss never leaves a row without its files. At
startup, impd removes the staging folder of each operation that is no longer open.

## The service

Create, hold, release and find an artifact through `ArtifactService`. Only a [fetch](#fetching)
skips it, and commits the rows of a set in one transaction of its own. The service returns an
expected refusal as a value, and throws only what a caller cannot plan for.

- `createArtifact` returns `created` with the artifact, or `refused`. It takes no transaction: it
  runs a durable operation, and that operation commits in transactions of its own. The database has
  one connection, so a caller that held a transaction open across the call would block the operation
  for good.
- A tag that names another artifact refuses the create with `ARTIFACT_TAG_TAKEN`, except a moving
  tag. An image name and an imp's `sleep` tag move to the new artifact in the same transaction. A
  checkpoint label never moves. The `sleep` tag is reserved: only a `sleep` artifact can take it,
  and any other kind is refused with `ARTIFACT_TAG_RESERVED`, whether the tag is free or taken.
- A holder is a known kind and a name, such as `pin:owner`. A holder with no name, or with a control
  character such as a NUL in its name, is refused with `ARTIFACT_HOLDER_INVALID`, by
  `createArtifact` and `holdArtifact` alike. The `artifact_holders` table checks the same rule.
- A hold that the create's own commit refuses, such as a tag that another artifact took during the
  capture, comes back from `createArtifact` as `refused`, even when the other artifact has let the
  tag go since.
- `holdArtifact` takes an optional transaction. It returns `refused` with `ARTIFACT_REMOVING` for a
  `removing` row and `ARTIFACT_MISSING` for no row, so nothing starts to use files that are going.
  It applies the tag rules above to a tag hold.
- `releaseArtifact` takes an optional transaction. It is idempotent and never removes files. Only
  retention removes the files of an artifact that has a row. A fetch whose commit fails removes the
  files it moved, because no row names them after the rollback.
- `readTagged` returns the `ready` artifact that a tag names.

## Creating an artifact

`createArtifact` runs the `artifact-create` durable operation and returns once the row is committed.
The operation has three steps.

1. Capture stages the files under a name that carries the operation's ID: `new-<operationId>`. A
   `tar` source writes `rootfs.ext4` into the staged folder with `mke2fs -d` straight from the root
   filesystem tar, so impd unpacks no tree and a stage that a restart cut holds only the image file.
   An `imp-disk` source copies the disk through the backend while the caller holds the guest's
   freeze. A restart in this step cannot rerun it, because a rerun would capture a later disk with
   no freeze held. The step fails and its undo drops the staged files. For the same reason, an
   `imp-disk` capture starts only for a create that a caller in this process waits on: a create that
   a restart left queued fails when recovery picks it up, and captures nothing.
2. Commit renames the staged files to the storage key, then writes the row, its tag or holder and
   its parent's hold in one transaction that also ends the step. A restart that finds this step
   running therefore finds no row. The step runs again, and its rename finds the files already
   moved.
3. Release drops the operation's holder, except for a create that a caller in this process waits on.

The operation holds each artifact it reads or writes as `operation:<operationId>`: the parent from
the start of capture, and the new artifact from its commit. Capture writes its undo record before it
takes the parent hold, so every cut that follows the hold runs the undo.

The holder drops when the operation ends. Undo drops it, after the staged files are gone, so an undo
that cannot remove them leaves the operation running and the hold in place. Release drops it for an
operation that recovery resumed. Release leaves it in place for a create that a caller waits on: the
service reads the committed row first and drops the holder after, because the row may have no tag
and no holder, and retention would take it in between.

At startup, impd drops every `operation:` holder whose operation is not running, before the runner
resumes the operations a restart cut. A queued operation has not started and holds nothing.

## Checking the files

`system.info` reports in `artifacts` each `ready` artifact whose disk file is missing or unreadable,
so an operator finds it before an imp boot or restore fails on it with `ENOENT`.
`ArtifactService.checkFiles` builds the answer on each call. It writes no row and no file, and a row
in state `removing` is skipped, because retention is taking its files.

```ts
const info = await client.system.info();
info.artifacts;
// → { bad: [{ id: 'img-01a2…', kind: 'image', name: 'pv-base', parts: [{ part: 'disk', problem: 'missing' }] }], badCount: 1 }
// → { bad: [], badCount: 0 } when every disk file is present
// → undefined from an impd that predates the check
```

- The check covers the `disk` part. A row that lists no disk has nothing to check, and a row that
  lists `mem` or `vmstate` beside the disk is checked for its disk alone.
- The backend's `readPartState(key, part)` stats the path that `openPart` returns, so the check
  follows each layout the backend reads, migrated images included. It returns `missing` on `ENOENT`
  or `ENOTDIR`, and `unreadable` on any other stat error. A migrated checkpoint on ZFS is a snapshot
  with no folder, so it is `present` while exactly one snapshot carries its ID and `missing`
  otherwise. A key that the backend cannot parse or place counts as `missing`. The call never
  throws.
- The check stats each file and never opens it. The seal checks a file's content.
- `bad` holds at most 50 artifacts, the oldest first by creation time and then ID. `badCount` counts
  every bad artifact.
- `name` is an image's or template's name tag in the `images` scope, never an alias, or a
  checkpoint's label in its imp's scope. A sleep, a boot template or an artifact with no such tag
  has `null`.
- A failure to read the artifacts table fails `system.info`. `/health` ignores the check, because a
  bad artifact leaves impd able to serve every other imp.
- A bad artifact stays listed until an operator re-adds the image or removes the artifact.

`impz info` prints one `artifacts` line, and `impz info --json` prints the field as `system.info`
returns it:

```text
artifacts   2 bad: image pv-base (disk missing), checkpoint before-upgrade (disk unreadable)
artifacts   none bad
artifacts   unknown (impd 8.20.0 predates it)
```

The CLI prints `unknown` when the field is absent, and never reads an absent field as `none bad`.

## Retention

The `artifact-retention` reconciler runs on a timer. In one transaction it marks `removing` each
`ready` row that has no tag, no holder and no child row. From then on a hold on that row fails, so
no holder can appear while its files go. It then removes each `removing` row's files through the
backend by storage key, and deletes the row once the files are gone. A failed removal keeps the row
`removing`, and the next pass retries it.

On XFS a removal deletes the directory. On ZFS it unmounts the dataset, marks its base snapshot for
deferred destroy and retires the dataset, and the reclaim destroys the dataset once no clone of it
remains. A failed removal on either backend keeps the row `removing`, so impd never reports the
remaining files gone. Removing a migrated image retires its dataset the same way, and removing a
migrated checkpoint marks the checkpoint's snapshot.

A pin is a `pin:<subject>` holder, and a pinned checkpoint outlives its imp. Destroying the imp
drops its `imp:` hold and its tags and leaves the pins, so retention keeps the checkpoint. On ZFS a
checkpoint of a new key is a clone under `artifacts`, so the retired disk is promoted away from it
and destroyed. A migrated checkpoint's snapshot stays unmarked, so the reclaim keeps the retired
disk until retention removes the checkpoint. On XFS a migrated checkpoint's folder moves to
`artifacts/retired/<imp ID>/<checkpoint ID>`, and its key resolves there while the imp's folder
lacks it. The host operator lists these with `checkpoints.listKept` and releases one with
`checkpoints.unpinKept`.

A child holds its parent as `artifact:<childId>`. The child drops that hold when its row goes, which
is after its own files are gone, so a parent never loses files a child still needs. Retention never
marks a parent while a child row names it, even when someone releases the child's hold on it
directly, and it leaves the files of a `removing` parent alone until the child row is gone.

## Sealing

The `artifact-seal` reconciler gives each artifact a content digest, the digest of its OCI image
manifest. The same bytes get the same digest on any host. It runs in the background, so a create, a
wake and a sleep never wait for it.

### The manifest

The manifest holds no ID, no time and no retention. All three JSON documents are in canonical form
([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)), and the digest is the sha256 of the manifest's
bytes.

- `artifactType` is `application/vnd.impz.<kind>.v1`.
- The config blob, `application/vnd.impz.artifact.config.v1+json`, holds the kind, the part names,
  the parent's digest (or null) and `meta`.
- Each part is one uncompressed layer with the part's size and sha256. Its type is
  `application/vnd.impz.part.<part>.v1`, except a `delta-<n>` part, whose type is
  `application/vnd.impz.part.disk-delta.v1` for every `n`.

A `disk` part is the raw ext4 image on every backend. It is `disk.ext4` for a captured imp disk, and
`rootfs.ext4` for a disk that a tar built.

### Reading the bytes

`openPart(key, part)` on the storage backend returns the path of a part's file. For a new artifact,
on XFS and on ZFS, the path sits in the artifact's folder under `artifacts/`; for a migrated one, it
sits at the old place. On ZFS a new artifact's folder is the mount point of the artifact's own
dataset, so the seal reads the file through the mount and runs no `zfs` command. The read takes none
of the backend's locks, because the files of a `ready` artifact never change.

### A seal pass

Each pass of the reconciler seals the oldest `ready` row that has no digest, and repeats until no
row is due. One seal runs at a time.

1. Seal the parent first when it has no digest, because the child's config names the parent's
   digest. A child whose parent is migrated and not demanded, or is in its backoff, waits: the pass
   never seals or retries a parent for it.
2. Read each part's size and hash it in a child process run as `ionice -c3 nice -n19`, at idle I/O
   priority and the lowest CPU priority. The child prints no file name, so a path with a backslash
   cannot change its output, and it streams each file, so impd never holds a part in memory. An
   abort of the reconciler kills the child. The seal holds neither the storage gate nor an imp's
   lock.
3. Build the manifest, then write `digest` and clear `seal_error` and the failure count in one
   update.

The update applies only to a row that is still `ready` and has no digest. A row that turns
`removing` mid-seal never gets a digest.

A failed seal writes `seal_error`, adds one to `seal_failures` and sets `seal_retry_at`. The wait
before the retry doubles with each failure up to a cap
([`build-seal-retry-at-ms.ts`](../../../packages/daemon/src/vm/storage/artifacts/build-seal-retry-at-ms.ts)
holds the values). The seal logs each success with the artifact ID, its byte count and its duration,
and each failure.

The seal skips a migrated artifact, which carries `seal_deferred`, until a caller waits for its
digest.

### Waiting for digests

`waitForSeals(ids, signal)` on `ArtifactService` clears `seal_deferred` for the IDs and their
parents, wakes the reconciler and resolves with the artifacts, in the order given, once each has a
digest. It rejects when an artifact is missing or `removing`, when a seal of one has failed 3 times,
and when the signal aborts. The wait reads its rows again after each seal attempt and each
reconciler pass, so a row that retention removes during a backoff ends the wait. The reconciler
keeps retrying after the third failure, so a later wait can succeed once the cause is gone.

## Sets

A set is a group of artifacts that impd publishes to a repository, and fetches from one, as one OCI
image index. Nothing in impd calls `ArtifactSets` yet. Its repositories are `registry`, which exists
when `IMP_ARTIFACT_REGISTRY` is set (see [configuration](../../guides/configuration.md)), and
`peer`, another host's store. A caller names a registry by its kind, and impd resolves the kind to
the repository that its setting configures, so a caller can reach no other registry. A fetch from
`peer` names the host's URL, its issuer and a ticket, which the operation stores in its params, so a
restart reads from the same host. The code is in `packages/daemon/src/imp-ops/artifact-sets/`, above
`ArtifactService`.

### Publishing

`publishSet` is the `artifact-publish` operation. Its steps are `hold`, `seal`, `upload`, `index`
and `release`:

1. `hold` adds each artifact's parents to the set. In the transaction that ends the step, it writes
   an `operation:<id>` holder and the request's `holder`, such as `set:move/<ticketId>`, on every
   artifact, so the database refuses a bad holder before any byte leaves the host. Its undo drops
   only the `operation:` holder.
2. `seal` waits for every artifact's digest with `waitForSeals`.
3. `upload` hashes each part, stores the digests in `part_digests`, builds the config and the
   manifest with the same builder as the seal, and refuses when the manifest's digest differs from
   the row's. It then puts the config, each part and the manifest in the repository, skipping a blob
   that the repository already has.
4. `index` writes the index last, so its presence in the repository means every blob is there. Each
   manifest entry carries the artifact's ID, kind and tags in the `dev.impz.artifact.*` annotations,
   and the index carries the caller's annotations. When the repository rejects the write, the step
   reads the index back, and goes on when the repository holds this index: a registry can store an
   index and lose its answer. Otherwise the step fails.
5. `release` drops the `operation:` holders.

Every step reruns after a restart. The publish never drops the request's holder, whether it
succeeds, fails or is cancelled. The caller owns that holder, and drops it with `ArtifactService`
when the set is done with, so the set stays while a receiver fetches it. Because `hold` writes the
holder before anything leaves the host, an index never exists without it until the caller drops it.
A publish that fails can leave the holder on artifacts that no index names, until the caller drops
it. Two publishes under one holder share its rows, and neither drops them.

### Fetching

`fetchSet` is the `artifact-fetch` operation, with the steps `stage`, `commit` and `release`.

- `stage` reads the index, and checks each manifest and config against its digest. It refuses a set
  whose artifact names a parent digest that is neither in the set nor stored on this host. It seals
  each artifact whose ID is already stored here, and refuses the set when the stored digest differs
  from the set's. When the digests match, it leaves the stored artifact as it is. A fetched
  artifact's files sit at its ID, so it refuses an ID that has the form of a migrated key, such as
  an image's digest, an ID that starts with `new-` or `fetch-`, which a staged folder carries, and
  the ID `retired`, the folder of the retired checkpoints. It also refuses an artifact whose parts
  differ from the parts of its kind, which the next paragraph lists. It asks the disk budget for
  room for every part that it will stage, or for less when its caller names less, so a fetch that
  would eat into the host's reserve fails before it writes a byte. A move asks for only the data its
  disk holds, because the fetch writes a sparse disk's holes as holes. When the caller names the
  room, the fetch counts the data it writes and refuses the write that would pass that room. A move
  holds that room itself from the fetch through the imp's creation, so its fetch holds none of its
  own; a fetch that a restart reruns holds its own. It then streams each part of an artifact not
  stored here into a staged folder, `fetch-<operation ID>-<artifact ID>`, hashes the bytes as they
  arrive, and refuses the fetch on a mismatch.
- `commit` writes the rows, the tags and the holders in one transaction, and, inside that
  transaction, moves each staged folder to the artifact's ID right after it inserts the row. The
  database lets one writer in at a time, so a row that is absent stays absent while the transaction
  runs. A fetch that finds the row of an artifact that another fetch committed first, with the same
  digest, adds its holders and leaves the files at the ID alone. A commit that fails removes the
  files that it moved. The rows have their digest set and `seal_deferred` 0, so the seal never
  rehashes them. Each artifact gets the caller's holder, and `keep` also writes the index's tags. A
  tag that names another artifact here refuses the fetch, whatever its scope: the fetch never moves
  an image tag or a sleep tag.
- A fetch that fails or is cut leaves no row. The undo of `stage` removes every staged folder whose
  key starts with `fetch-<operation ID>-`, and never the files at an ID. The `release` step does the
  same, so a rerun that finds an ID already stored here leaves no staged folder behind. At startup,
  before the runner resumes anything, impd also removes each staged folder of a fetch whose
  operation is not queued or running, so a crash before the undo record leaves nothing behind
  either.

A fetch takes the parts that the artifact's kind has: `disk` for an `image`, `template`,
`checkpoint` or `move-disk`, and `vmstate` and `mem` for a `sleep` or `boot-template`. It refuses a
set whose artifact has other parts with `SET_INVALID`, naming the kind and the parts. Each part goes
to the file that the backends read: `disk.ext4`, `vmstate` and `mem`. A fetched artifact carries
only its parts and its `meta`.

A fetch writes `mem` and `disk` sparse: it seeks over each all-zero page, so a memory file that is
mostly zeros takes the space of its data, and it hashes every byte as it arrives. The size that the
row records is the allocated bytes, as a committed sleep records it. A publish still sends every
byte, because an OCI layer has no holes.

A `move-disk` artifact is the disk of a stopped imp. A caller makes sure the imp is stopped, because
the capture reads no imp state. It has its own kind so that the list of an imp's checkpoints, which
reads the `checkpoint` kind, never shows it.

Every call that `ArtifactSets` makes to a repository takes the operation's abort signal, so an abort
or a cancel ends the `oci-fetch` process even when the registry has stalled.

### The peer repository

A publish to `peer` writes no blob anywhere. `hasBlob` is true for a digest that a ready, sealed
artifact of this host serves, `putBlob` drops its body and refuses a digest that none does, and
`putIndex` upserts the row in `set_indexes`.

A fetch from `peer` reads the index and each blob with signed GETs, signed as the receiver. The
reader checks each answer's signature, and for a blob checks that its `Content-Digest` names the
digest it asked for, then hashes the bytes as the fetch writes them. A signed `404` of the index
fails the fetch with `SET_MISSING`, and a signed `404` of a blob with `BLOB_MISSING`. An answer with
no signature, or a body that stalls past the idle limit, whatever its status, fails the fetch with
no row and no staged folder.

The sender serves only blobs in the closure of the index: the manifests it names, their configs and
their parts. It rebuilds the text of each manifest and config from the row and its `part_digests`,
and names them by the digests the row stores, so a read hashes nothing. It serves nothing for a row
with missing digests. Dropping the holder of one artifact leaves the index, and the artifact's blobs
stay readable until retention marks the artifact `removing`. Retention does that only when no tag
and no hold is left, so a tag or another hold keeps the sender serving it.

A publish under a name that already has an index replaces the index and drops the old holder's hold
on the artifacts that the old index named. `releaseSet` drops the holder's hold on the artifacts of
the index it removes, and no other hold of that holder, so a holder such as `pin:keep` keeps its
hold on an artifact that no set names. Another set that has the same holder and names the same
artifact keeps that hold, in a release and in a republish alike.

`packages/daemon/bench/measure-peer-fetch.ts` starts two test impds, each in a process of its own,
and the receiver fetches a move-disk of random bytes through its own artifact sets from the sender's
API server. The script prints the time, the bytes per second and the peak resident memory of each
process. Run it with `--data-dir` set to a folder on a real disk, which the script refuses on a
tmpfs, and `--bytes` set to the size. The script works in a new folder under `--data-dir` and
removes only that folder. impd answers a peer's read only from a tailnet address, so the sender
listens on a private address of the bench host and allows that address with `IMP_E2E=1` and
`IMP_MOVE_TEST_CIDR`.

### The registry repository

`registry` runs the `oci-fetch` commands `blob-has`, `blob-put`, `blob-get`, `index-put` and
`index-get`, which use oras-go. Each takes the repository from impd's setting and no other source.
`oci-fetch` exits 3 for a blob or an index that the registry lacks. A registry keeps a manifest
apart from other blobs, so every blob command takes its media type. An index name becomes an OCI tag
by escaping each character that a tag cannot hold as `_` and its hex bytes.

`oci-fetch` follows a redirect only to HTTPS or to a loopback host, so a registry cannot send a blob
request to plain HTTP on another host. It ends a command that moves no byte for five minutes, or for
the Go duration in `OCI_FETCH_IDLE_TIMEOUT`, and when it receives SIGTERM.

`packages/daemon/bench/measure-artifact-upload.ts` pushes a real memory file and a real disk, each
at least the size the script requires, through `blob-put` to a local `registry:2` container. Give
the files with `--mem` and `--disk`. The script exits 1 when a file is missing or smaller, when a
push fails, or when the registry does not hold a pushed blob.
