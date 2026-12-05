# Missing artifact files

- **Status:** draft

An artifact is impd's record of stored files: an image, a template, a checkpoint, a sleep or a boot
template ([artifacts](../architecture/storage/artifacts.md)). When an artifact's disk file is gone,
each imp boot or restore that uses it fails with `ENOENT`, and nothing reports it until then.
`system.info` reports the ready artifacts whose disk file is missing or unreadable, up to 50 of them
and a count of all, so `impz info`, a dashboard or a host's upgrade script finds them first. impd
asks its storage backend for each file's path, so the check follows every layout the backend reads,
migrated images and checkpoints included.

## Shape

```mermaid
flowchart LR
  caller["impz info / a script"] -->|"system.info"| routes[system routes]
  routes --> check[artifact file check]
  check -->|"ready rows"| db[(artifacts table)]
  check -->|"readPartState(key, 'disk')"| backend[storage backend]
  backend -->|"stat of the part's path"| files[disk files]
```

## Contracts

```ts
// api: system-info-schema
const SystemInfoSchema = z.object({
  // …existing fields, version among them
  artifacts: ArtifactFilesSchema.optional(), // absent from an impd that predates the check
});

const ArtifactFilesSchema = z.object({
  bad: z.array(BadArtifactSchema).readonly(), // oldest first, by createdAt then id; at most 50
  badCount: z.int().nonnegative(), // every bad artifact, past the 50 too
});

const BadArtifactSchema = z.object({
  id: z.string(),
  kind: z.enum(['image', 'template', 'checkpoint', 'sleep', 'boot-template']), // the daemon's ArtifactKind
  // an image's or template's name tag (its tag in scope `images` with no alias_of, never an alias),
  // a checkpoint's label in its imp's scope, or null for a sleep, a boot template or no such tag
  name: z.string().nullable(),
  parts: z
    .array(z.object({ part: z.literal('disk'), problem: z.enum(['missing', 'unreadable']) }))
    .readonly(),
});
```

```ts
const info = await client.system.info();
info.artifacts;
// → { bad: [{ id: 'img-01a2…', kind: 'image', name: 'pv-base', parts: [{ part: 'disk', problem: 'missing' }] }], badCount: 1 }
//   or { bad: [], badCount: 0 } when every disk file is present
//   or undefined from an impd that predates the check
```

```ts
// daemon, the artifacts module: reads ready rows and asks the backend; writes nothing
const files = await artifacts.checkFiles();
// → { bad: [...], badCount: 1 }, the shape above

// storage backend, extended. Adapters: the XFS backend and the ZFS backend.
// Stats the path that openPart(key, part) returns: openPart only builds the path, and already places
// a migrated key. A key that openPart cannot parse or place counts as missing; it never throws.
readonly readPartState: (key: StorageKey, part: PartName) => Promise<'present' | 'missing' | 'unreadable'>;
```

`impz info` prints one line for it, and `impz info --json` prints the field as `system.info` returns
it:

```text
artifacts   2 bad: image pv-base (disk missing), checkpoint before-upgrade (disk unreadable)
artifacts   none bad
artifacts   unknown (impd 8.20.0 predates it)
```

## Constraints

- The check covers each artifact whose state is `ready`, and skips each in state `removing`. A
  running create's staged files have no row, so the check never sees them.
- The check covers the `disk` part alone: artifact files hold no other part yet. It ignores
  `config`, `vmstate` and `mem`, and a row that lists no `disk` has nothing to check.
- A part is `missing` when its stat fails with `ENOENT` or `ENOTDIR`, and `unreadable` on any other
  stat error. A file that exists with the wrong content is the seal's concern.
- The check stats files and never opens them. `checkFiles` over 1,000 artifacts on a stand-in
  backend finishes in under 100 ms, and a test asserts it.
- The check never changes a row or a file. A bad artifact stays listed until an operator re-adds the
  image or removes the artifact.
- A failure to read the artifacts table fails `system.info`, as any other read failure does.
- `/health` ignores the check: a bad artifact leaves impd able to serve every other imp.
- The CLI prints `unknown` when the field is absent, with the version from `info.version`, and never
  reads an absent field as none bad.

## Decisions

- **The check lives in `system.info`.** Every caller that reads impd's state already reads it, so a
  host's upgrade script needs one call after impd restarts.
- **impd asks the backend for each path.** A caller that builds paths outside impd breaks at the
  next layout change.
- **It runs on each call, not at startup only.** A stat of each disk file is cheap, and a file that
  goes missing while impd runs shows up on the next call.

## Builder decides

- The names of internal functions and files, and where the check sits in the artifacts module.
- How the system routes reach the check, within the daemon's layer order.
- The wording of the `impz info` line, within the three shapes above.
- Whether the check stats files in parallel to keep under 100 ms.

## Out of scope

- Repairing a bad artifact. An operator re-adds an image or removes a checkpoint.
- Checking a file's content against its digest. The seal reconciler owns content.
- Parts other than `disk`, until artifact files hold them.
- An alert. A host that wants one polls `system.info`.

## Plan

1. One impz PR: the schema field, `readPartState` on both backends, `checkFiles` in the artifacts
   module, the `system.info` route, the `impz info` line, and tests that fail without each part. The
   tests cover, on each backend: a missing disk, an unreadable disk, a migrated image whose disk
   sits in the old layout, a key the backend cannot place, a row that lists `mem` beside `disk`, a
   `removing` artifact that is skipped, the 50 cap with `badCount`, and the CLI's line for an absent
   field. The PR runs the verify skill, because it changes impd and the CLI.
2. In the same PR, move this design's facts into [artifacts](../architecture/storage/artifacts.md)
   and delete this file.
3. Release impz by merging its release PR.
