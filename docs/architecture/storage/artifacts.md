# Artifacts

An artifact is a set of stored files that impd keeps for as long as something refers to it. It has a
kind (`image`, `template`, `checkpoint`, `sleep` or `boot-template`), an ID, and tags and holders
that say why it stays. impd removes an artifact only when no tag and no holder names it. Images and
checkpoints are not artifacts yet: they keep their own tables and storage paths
([images](./images.md), [storage](./storage.md)), and no caller in impd creates an artifact yet.

## The tables

Three tables in impd's database hold every artifact.

- `artifacts` has one row per artifact: its kind, the imp it came from, the parent it was made from,
  its storage key, its state, its parts and its size. `state` is `ready` or `removing`. `digest` is
  empty until a content digest exists, and the storage key is unique.
- `artifact_tags` maps a scope and a name to one artifact. The scope is `images`, `boot`, or
  `imp:<id>` for the labels of one imp, so a scope and a name name one artifact at a time.
- `artifact_holders` holds one row per pair of an artifact and a holder. A holder is `imp:<id>`,
  `artifact:<id>` for a child that needs its parent's files, `pin:<subject>`, or `operation:<id>`
  for a running operation.

A row that a tag or a holder names cannot be deleted. An artifact keeps the ID of the imp it came
from with no foreign key, because the artifact outlives the imp.

## Storage keys

A new artifact's storage key is its ID: a UUIDv7 with a prefix for its kind (`img-`, `tpl-`, `cp-`,
`sl-`, `bt-`). Two artifacts with the same bytes never share files, so removing one never takes
bytes from the other. On XFS the files sit in `artifacts/<key>/` in the data directory. On ZFS they
sit in a dataset of that name under the `artifacts` dataset, mounted at the same path. The sweep of
orphaned storage leaves both alone.

## The service

`ArtifactService` is the one way to create, hold, release and find an artifact. `holdArtifact` and
`releaseArtifact` take an optional transaction, so a caller can commit its own row with its holds.

- A tag that names another artifact fails the create, except a moving tag. An image name and an
  imp's `sleep` tag move to the new artifact in the same transaction. A checkpoint label never
  moves.
- `holdArtifact` fails with `ARTIFACT_REMOVING` on a `removing` row, so nothing starts to use files
  that are going.
- `releaseArtifact` is idempotent and never removes files. Removal is the retention reconciler's
  work alone.
- `readTagged` returns the `ready` artifact that a tag names.

## Creating an artifact

`createArtifact` runs the `artifact-create` durable operation and returns once the row is committed.
It takes no transaction, because the commit is the operation's own.

1. Capture stages the files under a name that carries the operation's ID: `new-<operationId>`. A
   `tar` source writes through the tree writer, which copies a finished root filesystem into the
   staged directory, and an `imp-disk` source copies the disk through the backend while the caller
   holds the guest's freeze. A restart in this step cannot rerun it, because a rerun would capture a
   later disk with no freeze held. The step fails and its undo drops the staged files.
2. Commit renames the staged files to the storage key, then writes the row, its tag or holder and
   its parent's hold in one transaction. If a restart cuts it, the operation looks for the row: when
   it exists the step is done, and when it doesn't the step runs again and finds the files already
   moved.
3. Release drops the operation's holder.

The operation holds each artifact it reads or writes as `operation:<operationId>`: the parent from
the start of capture, and the new artifact from its commit. It drops that holder when it ends by
success, undo or failure. At startup, impd drops every `operation:` holder whose operation has
ended, before the runner resumes the operations a restart cut. A resumed operation drops its own
holder when it ends.

## Retention

The `artifact-retention` reconciler runs on a timer. In one transaction it marks `removing` each
`ready` row that has no tag and no holder. From then on a hold on that row fails, so no holder can
appear while its files go. It then removes each `removing` row's files through the backend by
storage key, and deletes the row once the files are gone. A failed removal keeps the row `removing`,
and the next pass retries it.

A child holds its parent as `artifact:<childId>`. The child drops that hold when its row goes, which
is after its own files are gone, so a parent never loses files a child still needs. The parent is
marked on the pass after.
