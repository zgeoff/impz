# What an imp is, and what each copy of it brings along

impd makes an imp in five ways: from an image, by a disk fork, by a memory fork, from another host
and from a backup. The core holds one definition of an imp, with a rule for each field on each path.
A new field doesn't compile until every path has a rule for it.

[Holding an imp](./holding-an-imp.md) says who may change an imp, and
[the life of an imp](./life.md) says how each change runs.

## Make an imp and copy one

```ts
// new: resolve() runs only for a key that the core hasn't seen
const made = await imps.createImp({
  retry: { caller, key, request },
  resolve: async () => ({ from: { given, parts }, by, files: imageFiles, start: 'running' }),
});
// => { id, operationID, isRetry: false, left: [], ended }, or a refusal

// a fork: the copy carries what the rules say, and the caller gives the rest
const fork = await imps.createImp({
  from: { copy, given: { name: 'web-2', project: null, labels: {}, owner: null } },
  by,
  files: captured.id,
  start: 'running',
});
```

`createImp` is the only way in. It answers once one transaction has stored the row, the parts, the
holds on the files, the claim, the caller's rows from `also` and the work that finishes the imp.
`ended` settles when that work does.

| Path                       | Copy   | Starts as                                 | ID                                    |
| -------------------------- | ------ | ----------------------------------------- | ------------------------------------- |
| new                        | none   | running or stopped                        | new                                   |
| disk fork, checkpoint fork | `twin` | running, or stopped when asked            | new                                   |
| memory fork                | `twin` | sleeping                                  | new                                   |
| received from another host | `same` | stopped, or sleeping when its memory came | the sender's                          |
| restored from a backup     | `kept` | stopped                                   | the old one when it is free, else new |

## One rule for each field on each path

```ts
// carry: the copy brings it. ask: the caller gives it. set: always this value.
const someRules = {
  name: { new: 'ask', twin: 'ask', same: 'carry', kept: 'ask' },
  httpPort: { new: 'ask', twin: 'carry', same: 'carry', kept: 'carry' },
  coldBoots: { new: { set: [] }, twin: { set: [] }, same: 'carry', kept: { set: [] } },
};
```

[`FIELD_RULES`](../../../services/daemon/src/core/definition/field-rules.ts) has such a line for
each of the 18 fields.

- `Given<path>` is the set of fields that a path marks `ask`, so a caller that leaves one out
  doesn't compile.
- `imageName` and `imageDigest` are facts about where the disk came from. No copy looks the image
  up, so a copy works after the image has gone from the host.
- `needsNewIdentity` makes the next boot or wake give the guest its own machine ID and SSH host
  keys. A restore asks for it, because only the caller knows whether the original still lives.
- `diskBytes` is corrected to the size of the disk that the driver made, in the transaction that
  ends the create.
- `coldBoots` keeps the last four, for clients that ask why a session ended.

Some fields look like a feature's, and stay in the core. Imps and their services share one space of
host names, so the core holds each name with its port: `httpPort` and `servicePorts`. Backups and
templates both obey `isBackedUp`, and neither may import the other. The core counts the `uses` of an
imp under the word that each opener gives, and knows none of the words.

## The status of an imp

The definition says what an imp is. The status says what it is doing. One function decides each
change to it, and one private writer stores the answer with the event for it. `disk-made`,
`memory-spent`, `disk-measured` and `disk-fitted` log none, because no client waits for them.

```ts
decideImpChange(imp, {
  kind: 'running',
  vmID: 'vm-12',
  isDiskFitted: true,
  how: 'woke',
  bootID: '0f3c…',
  madeWith: hostFacts,
});
// { kind: 'write', status: { …imp, state: 'running', vmID: 'vm-12', memory: null, … } }, or null
```

`ImpStatus`, the facts and the function are in
[`decide-imp-change.ts`](../contract/core/inside/decide-imp-change.ts), and no feature can name
them.

A fact is something that has happened. `decideImpChange` is pure. A fact that doesn't fit gives
`null`, and then the writer stores nothing and logs no event:

| Fact            | Accepted when                                                        | Writes                                                                                                                          |
| --------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `rebooted`      | the same status object still carries the fault hold                  | clear the host fault hold and the boot ID                                                                                       |
| `disk-made`     | the imp is new                                                       | the size, and the files that the disk needs                                                                                     |
| `running`       | the claim lets its owner run the imp, and no other VM is on the row  | the VM and no memory or pending identity reset. A cold boot adds its boot ID, cause and time to `coldBoots`                     |
| `memory-spent`  | the imp sleeps with that memory                                      | no memory, and why the next boot is cold                                                                                        |
| `sleeping`      | the imp ran, is new, or was woken by a guest that never ran          | the memory; the VM goes                                                                                                         |
| `stopped`       | it names the VM on the row                                           | no VM, no memory, and the cause                                                                                                 |
| `failed`        | it names the VM on the row                                           | the error; the VM stays named when it won't die                                                                                 |
| `disk-swapped`  | there is no VM                                                       | size, needed files, whether to make an identity; no memory; asleep becomes stopped                                              |
| `disk-grown`    | the size isn't smaller                                               | the size, and that the next start fits the file system to it                                                                    |
| `disk-measured` | always                                                               | the size, and that the next start fits the file system when the disk is larger than the row says; the state and the memory stay |
| `disk-fitted`   | the running VM matches, or both IDs are null in `stopped` or `error` | the file system fits the disk                                                                                                   |
| `claim`         | the token fits, as [the claim rules](./holding-an-imp.md#claims) say | the claim                                                                                                                       |
| `removed`       | there is no VM                                                       | nothing: the row is deleted                                                                                                     |

A fact about the end of a VM names that VM, so one that comes late never touches the VM that came
after. It names `null` when the row names none: a first boot that failed is `failed`, an imp made
stopped is `stopped` with no cause, and a missing disk is `failed`. A row is never put back to
`creating`. The same writer keeps `awakeMs`, `wakes`, `sleptAtMs`, `coldBoots`, `madeWith` and
`diskChangedAtMs`, since each follows from the fact.

The function in [impd](../../../services/daemon/src/core/state/decide-imp-change.ts) has the facts
of today's starts, wakes and repairs as well, because those still run outside the core. Each goes
with the piece of the [plan](../plan.md#the-pieces) that brings its work in:

| Fact in impd today | What it says                                               | Becomes                                        | With the piece |
| ------------------ | ---------------------------------------------------------- | ---------------------------------------------- | -------------- |
| `booted`           | a cold boot worked                                         | `running`, with `how: 'booted'`                | 14.4           |
| `running`          | a wake worked                                              | `memory-spent`, then `running`, `how: 'woke'`  | 14.5           |
| `adopted`          | a VM was found running after a restart                     | `running`                                      | 14.5           |
| `lost`             | a VM was gone after a restart                              | `stopped`, or `sleeping` when its memory holds | 14.5           |
| `fallback`         | a wake failed, and the next start is cold or tries again   | `stopped`, or `sleeping`                       | 14.5           |
| `received`         | a move's claim ended at the target                         | the end of the claim, and no other fact        | 16.3           |
| `disk-written`     | a disk without a VM was written to, or grew under an error | the fact that changed the disk                 | 14.4           |

`disk-made` comes with 14.4. impd writes a claim and a removal in the core today, but not yet
through this function.

- `needsDiskGrow` asks the guest to retry on wake. The agent tries on every cold boot, regardless of
  the flag. A cold boot clears the flag even if the agent logs a failed resize.
- `madeWith` has the versions that the VM or the sleeping memory was made with. Compare it with
  `readHostFacts` to learn that an imp needs a restart after an upgrade.
- `diskChangedAtMs` is when the disk last could have changed. Start it when the disk is created and
  update it when the last VM ends, a restore or growth changes the disk, or impd finds a different
  size at startup. A fit that can write to an offline disk also advances it. Return null while the
  imp has a VM, even in `error`. A backup made after the last change has the same disk.
- Readers and followers see `Imp.hasHostFaultHold` independently of `Imp.hostFaultBootID`. Keep the
  hold even when impd cannot read the boot ID. A null ID alone tells impd nothing about the hold. In
  one imp turn and one write transaction, read the held row, check the host and apply `rebooted`
  only for a clear kernel fault flag or a known change of boot ID. An unreadable flag cannot prove a
  reboot. Pass the same status object to the fact and the decision. Never queue or replay the
  observation. If the hold is absent or the status object differs, the decision is `null`. Skip both
  the write and the event.

## Every column has one place

A test maps each column of the generated row type to its place, so a column that nobody placed fails
to compile.

```ts
type Place = keyof Definition | keyof ImpStatus | keyof Imp | 'core only';
const COLUMN_PLACES: Record<keyof ImpRow, Place> = {
  http_port: 'httpPort',
  vm_id: 'vmID',
  awake_since: 'core only',
  // …
};
```

| Column of the old row                                                                                 | Place                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| the 18 fields of the rules                                                                            | the definition                                                                                                                            |
| `state`, `error`, `vm_id`, claim columns                                                              | the status                                                                                                                                |
| `id`, `slot`, `created_at`, `last_active_at`, `last_request_at`, `slept_at`, `wake_count`, `awake_ms` | `Imp`, written by the core                                                                                                                |
| `awake_since`, `next_boot_cause`                                                                      | the core only                                                                                                                             |
| `firecracker_version`                                                                                 | `Imp.madeWith`                                                                                                                            |
| the `oops` hold, boot ID and new `host_fault_boot_id`                                                 | the core keeps the hold separately from `Imp.hostFaultBootID`                                                                             |
| `identity_reset_pending`, `disk_grow_pending`                                                         | the definition, still columns                                                                                                             |
| `move_state`, `move_ticket_id`, `kind`                                                                | a [claim](./holding-an-imp.md#claims)                                                                                                     |
| `ip`, `guest_link`, `jail_uid`                                                                        | the slot lease, the notes of saved memory and the VM driver: see [drivers](./drivers.md)                                                  |
| `hold_until`                                                                                          | `Imp.awakeUntilMs`, which [`features/leases`](../features/leases.md) writes with its own rows                                             |
| `egress_policy`, `egress_allow`                                                                       | [network policy](../services/network-policy.md)                                                                                           |
| `exposure`, the `public_*` columns                                                                    | [`features/public-exposure`](../features/public-exposure.md)                                                                              |
| `trust_pending`                                                                                       | a column of [`features/credential-broker`](../features/credential-broker.md)                                                              |
| `image_artifact_id`, `image_id`, `memory_fork_pending`                                                | dropped: a hold on [saved files](./files-and-checkpoints.md) keeps the image, and a memory fork is a create from files that already exist |

## Change an imp

| To change                                                                             | Call                          | Imp must be                            |
| ------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------- |
| name, project, labels, owner, ports, CPU limit and weight, last activity, awake until | `writeImp`, with no turn      | unclaimed, or the caller has the token |
| the disk's size, upward only                                                          | `held.resize`                 | held                                   |
| vCPUs, memory, maximum memory                                                         | `held.resize`                 | held and stopped                       |
| image fields, backup flag, the two `needs` flags, cold boots                          | no call: the core writes them |                                        |

- `held.resize(size, also)` takes what `writeImp` would change as well. One update of the vCPUs, the
  labels and the project is one commit, and all of it lands or none.
- A name is free within its project. Host names are free across the host, for imps and services
  together. Both are checked in the transaction that writes them. A name in the core's
  `reservedLabels`, such as the label of `IMP_API_HOST`, answers `NAME_RESERVED` on every path that
  gives one.
- `findNameClash` gives the same answer ahead of long work, for one imp or for a batch. It reserves
  nothing. The data of its `CONFLICT` is `{ impIDs }`, the imps in the way, and its message names
  none, because the core knows no caller.
- An absent project is its own scope: a bare name never matches an imp in a project.
- A new CPU limit reaches a running VM after the commit. When that fails, the answer says so, and
  the next start applies it.
- `lastActiveAtMs` and `lastRequestAtMs` log no event.
  [Holding an imp](./holding-an-imp.md#when-an-imp-was-last-used) says when each is written.

## Parts: what features add to a copy

A feature with something to carry gives the core one part, made with `definePart`. The core reads
every part when it exports, and writes every part when it creates.

```ts
const checkpointsPart = definePart({
  name: 'checkpoints', // the name it is stored under
  initial: { list: [], pins: 0 },
  parse: parseTravelling, // also reads what an older backup wrote
  files: (value) => value.list.map((one) => one.files), // the saved files that travel along, oldest first
  read: readTravelling,
  write: writeTravelling, // answers what it left behind, or refuses the whole create
  rules: { twin: 'silent', same: 'carry', kept: 'carry' },
});
```

The type is [`Part`](../contract/core/part.ts).

- `drop` and `refuse` act only on a value other than `initial`. What is dropped comes back in
  `CreatedImp.left`, and the caller passes it on.
- With `silent` the core writes and reports nothing. Use it for what nobody expects on that path,
  such as the leases of a fork's source, or when the caller of `createImp` brings the rows in
  `also`, with rights that only it knows. A fork brings [grants](../services/secrets-and-grants.md)
  that way.
- With `files`, saved files travel with the part. `ImpCopy.files` lists those of all parts. Whoever
  sends the copy holds them in the transaction of the export, and sends them under the same IDs. The
  part's `write` then holds them for the new imp. So the checkpoints of an imp cross in a move and
  in a backup, and neither feature knows that there are checkpoints.
- A new imp takes the values in `parts`, and `initial` for a part that isn't there.
- When one part refuses, no imp exists.

## A copy is a stored format

`ImpCopy.toJson()` goes to other hosts and into backups. Only `exportImp` and `parseCopy` make an
`ImpCopy`. It holds a version, the path, the definition, the parts by name and what they left
behind.

- `parseCopy` reads the older versions that a backup can hold, and fills a field that the version
  lacks with the value named beside that version's reader. A move always carries the current
  version, because both hosts run one release, and needs no reader of its own.
- It refuses a newer version, an unknown field and another path with `UNREADABLE_COPY`.
- A part that this impd doesn't have is reported in `left`.
- `exportImp` reads the definition and every part in the caller's transaction, with the proof. For a
  move it throws unless the imp is claimed.

### Rights that go on the way

A move may take hours, and a grant can be revoked from the claimed imp at any time. So the source
exports the imp again in the commit that hands it over, and sends that copy with its answer. The
target calls `narrowImp` with it in the commit that ends its own claim. Each part with a `narrow`
removes the rights that the copy lacks, and adds nothing. A copy that can't be read leaves the claim
in place. Start-up refuses a feature that has a `'right'` table and no `narrow`.

This second export is for rights alone, on a cold move and on a warm one. It brings nothing else to
the target. Without it, a grant that was revoked on the way would come back there.

## Hard case: the same create sent twice

A client asks for `web` from `tools:1`, loses the answer and asks again an hour later. `tools:1` has
been removed since.

```ts
const second = await imps.createImp({
  retry: { caller: 'token:ci', key: 'create-web', request: { name: 'web', image: 'tools:1' } },
  resolve: () => prepareCreate({ name: 'web', image: 'tools:1' }), // never runs: the key is known
});
// => { id: <the first imp>, isRetry: true, ... }
```

The key is looked up before anything else. The same key with another request is refused with
`CONFLICT`. A key lasts until 24 hours after its create ended, as it does for all stored work. When
two calls bring one key at once, the second waits for the first to store it.

The key, the row and the stored work commit together. So a create that was cut goes on after a
restart, and a repeat gets the same imp and the same operation.

## What can arrive in the middle

| Event                        | While an imp is made                                                                                                          | While one is exported                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| a kill, a reboot             | before the commit there is nothing; after it the work [goes on](./life.md)                                                    | the transaction ends, and nothing changed       |
| the guest or its VM dies     | the imp ends in `error`, and stays to look into                                                                               | no effect: an export reads rows                 |
| the imp is destroyed         | waits for the create; cancel the create to end it sooner                                                                      | the export or the removal comes first           |
| the same request comes twice | one imp                                                                                                                       | a second, equal copy                            |
| the source changes           | no effect: the copy is a value                                                                                                | the change comes before or after, never between |
| the disk is full             | refused, or undone, and no imp stays                                                                                          | no effect                                       |
| an upgrade                   | the new impd finishes the stored work, unless it [dropped the kind](../route.md#work-that-is-still-open) and refuses to start | an older backup is read, a newer copy refused   |

## What stays and what changes

| Behaviour                                                     |         | Held by the test                                                                                         |
| ------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| Name rules, one name in two projects, one space of host names | kept    | `list-imps.test.ts`: "createImp writes no row for an imp whose host label is taken"                      |
| A retry key gives the first imp, after a restart too          | kept    | `create-imp-creates.test.ts`: "it answers a retry with the first operation after impd restarts"          |
| A failed boot keeps a new imp in `error`                      | kept    | `create-imp-creates.test.ts`: "it keeps the imp in error when its boot fails, and gives the same reason" |
| A fork carries the main port, as it does service ports        | changed | new                                                                                                      |
| A fork or restore reports what it left behind                 | changed | new                                                                                                      |
| One update of size, labels and project is one commit          | kept    | new                                                                                                      |
| A fork works without its image's name                         | changed | new                                                                                                      |

## What holds each rule

| Rule                                | Held by                                        | A bad case that the check refuses | It can't see                 |
| ----------------------------------- | ---------------------------------------------- | --------------------------------- | ---------------------------- |
| Each field has a rule for each path | the type of `FIELD_RULES`                      | rules without `httpPort`          | whether the rule is right    |
| One way to create                   | `ImpCopy` can't be written by hand             | an object that looks like a copy  | nothing known                |
| Each column has a place             | the column test                                | a new column                      | what the column means        |
| One place decides the status        | lint: one file updates the status columns      | an update in another core file    | a wrong rule in the function |
| A backup stays readable             | a saved copy from each release, read in a test | a reader that drops a version     | a release with no saved copy |

## Builder decides

File names, the layout of the claim columns, the wording of refusals, how a version's reader is
written, and whether labels and ports stay JSON columns.

## Designer's calls and assumptions

- The paths say what a copy is, and not which feature makes it, so another feature can use one. The
  names `fork`, `move` and `backup` were turned down, because they put the names of features into
  the core.
- A copy with an unknown field is refused. Reading around it would lose the field. The cost is that
  no imp moves while two hosts run different releases.
- A copy brings `needsDiskGrow`, because a memory fork wakes with no boot to grow its filesystem.
- The designer assumed that nothing outside impd reads the columns that leave the row. Check with a
  search of `deploy/` and `scripts/` first. If something does, it reads the API instead.

## Open questions

- The owner settles whether an imp keeps its creation time, wake count and awake time when it moves.
  "Keep" is the pick, since it keeps its ID and its boot record, and needs one more carried field.
  Until then a moved imp starts them again, as it does now.

## Build it

1. Collect the definition and the rules in the core, and make the five field lists read them. An old
   imp with no image name gets its digest as the name. Change nothing else.
2. Move the state table into `decideImpChange`, with today's callers. Add the column test.
3. Give the fork, the move and the backup `exportImp` and `parseCopy`, one at a time. `parseCopy`
   reads the backup manifest of each release since 9.0.0.
4. Declare the parts of policy, exposure and grants over their old columns, in
   [step 12 of the route](../route.md#12-claims).
5. Bring the internal create and the API's create to one `createImp`, and delete the other. This
   needs the stored create of [the life page](./life.md). An upgrade
   [refuses](../route.md#work-that-is-still-open) while a create of the old kind is open.
6. Move each feature's columns to its table when that feature moves.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] An imp field with no rule for a path does not compile:
      `it doesn't compile when an imp field has no rule for a path` in
      `core/definition/field-rules.test.ts`
- [ ] "it doesn't compile when a column of the imp row has no place" passes.
- [x] An imp whose image has gone is forked, and keeps its main port:
      `it forks an imp whose image has gone and keeps its main port` in
      `imp-ops/checkpoints/checkpoint-service.test.ts`
- [ ] "it carries every carried field through a move and a backup" passes on an imp whose every
      field differs from its default.
- [x] "it answers a repeated create after its image was removed" passes, in
      `imps/imps/create-imp-creates.test.ts`
- [ ] "it refuses a copy with a field it doesn't know, and writes nothing" passes.
- [ ] "it leaves no grant at the target that was revoked after the export" passes.
- [x] A late sleep of a VM that another VM replaced is refused:
      `it refuses a late sleep of a VM that another VM replaced` in
      `core/state/write-imp-fact.test.ts`
- [x] The backup of each release since 9.0.0 is read, from `v9.0.0-rc` to `v9.0.0-rc.16`:
      `#restoreBackup reads the backup written by v9.0.0-rc.16`, and the same for each release, in
      `imp-ops/backup/run-restore.test.ts`
- [x] A search finds one insert into `imps`. `bun run lint:old-paths` runs the search, and
      `it refuses a second insert into imps` in
      [`check-old-paths.test.ts`](../../../scripts/ci/check-old-paths.test.ts) proves that it fails
      on another insert.
