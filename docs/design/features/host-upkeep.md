# Host facts, clean-up, database copies and upgrades

This page settles how an agent learns that a host is healthy, frees room on it, and moves it to
another release. Most facts about a host belong to other parts, and this feature joins what they
answer. It owns the two calls that work on the host as a whole: clean-up and the copy of the
database.

```ts
await client.system.fits({ name: 'web', memoryMib: 4096, maxMemoryMib: 4096 });
// { fits: false, reasons: [{ code: 'RAM_BUDGET_EXCEEDED', message: '…' }], sleepsOthers: false, … }

await client.system.gc({ dryRun: true, waitSeconds: 25 });
// { operationID: 'op_90', state: 'succeeded', result: { files: { removed: […], kept: […] } }, … }
```

## What it needs

```ts
// features/host-upkeep
export interface HostUpkeepDeps {
  readonly imps: Pick<Imps, 'listImps' | 'readHostMemory' | 'readHostFacts'>;
  readonly files: Pick<Files, 'sweep' | 'readDiskUse' | 'withRoom' | 'listFiles'>;
  readonly access: Pick<Access, 'checkHost'>; // who may read which warning is about what
  readonly defaults: ImpDefaults; // the same section that the imps API gets
  readonly isStarted: Core['isStarted'];
  readonly transact: Core['transact'];
  readonly operations: Pick<Core['operations'], 'begin' | 'start' | 'list' | 'follow'>;
  readonly copyDatabase: Core['copyDatabase'];
  readonly copies: CopyFolder;
  readonly newID: () => string;
  readonly nowMs: () => number;
  readonly log: Log;
  readonly version: string; // of impd
  readonly hostID: string;

  // every part of the list, this one left out
  readonly parts: readonly SharedAnswers[];
}

// adapter: a folder that only impd reads, with mode 0700
export interface CopyFolder {
  readonly databaseBytes: () => Promise<number>;
  readonly pathOf: (name: string) => string; // with ".partial" until it is finished
  readonly has: (name: string) => Promise<boolean>;

  // opens the partial copy, checks it, and gives it its name
  readonly finish: (name: string) => Promise<DatabaseCopy>;
  readonly removePartial: () => Promise<void>;
}

export interface DatabaseCopy {
  readonly path: string;
  readonly sizeBytes: number;
  readonly lastMigration: string;
  readonly impVersion: string;
  readonly createdAtMs: number;
  readonly integrity: string; // "ok", or what SQLite's check says
}
```

Each part declares its share of these answers on itself:
[`ApiPart`](../../../services/daemon/src/api/types.ts) has `readHostInfo`, `listWarnings`,
`isReady`, `flags` and `checkFit`. The composition root hands this feature the clean-up that
`system.gc` runs. The input and the answer of `system.fits` are in
[`fit-schema.ts`](../../../libs/api/src/schemas/fit-schema.ts). `FitAsk`, the input of a `checkFit`,
is in [`core/fits/types.ts`](../../../services/daemon/src/core/fits/types.ts).

| Procedure or route    | Who may call it            | Answers                                                        | Refuses with                           |
| --------------------- | -------------------------- | -------------------------------------------------------------- | -------------------------------------- |
| `GET /health`         | anyone who reaches the API | `status`, `ready`, and the warnings with no name in them       | none                                   |
| `system.info`         | `read` on anything         | the facts of this page, and each section                       | none                                   |
| `system.features`     | `read` on anything         | impd's version and every part's `flags`, with nothing measured | none                                   |
| `system.fits`         | `manage` on anything       | `Fit`: each reason why a create would be refused               | `BAD_REQUEST`                          |
| `system.gc`           | `manage` on the host       | `Changed` of what was removed and kept                         | none                                   |
| `system.copyDatabase` | `manage` on the host       | `DatabaseCopy`                                                 | `BAD_REQUEST`, `CONFLICT`, `DISK_FULL` |

A clean-up and a copy go on when the caller leaves, and declare `answersWithin: { hours: 1 }`. The
feature has one route, one stored operation, two loops, `beforeImps` and `afterImps`. It has no
table, hook, part or field. The operation of a clean-up keeps its result for as long as impd keeps
ended operations.

## Reading the host

- `system.info` asks every part's `readHostInfo` at once, and puts each answer under the part's
  name. A part that is late is handled as in
  [features and wiring](../core/features-and-wiring.md#when-one-answer-has-facts-from-many-parts),
  so a DNS provider that hangs delays no login.
- Its own facts are the host's ID, the version, the figures of `readHostMemory` and `readDiskUse`,
  the count of imps by state, and the versions in `readHostFacts`. It also lists the saved files
  with `isMissing`: the ID, the kind and who holds them, the oldest 50, and the count of all.
- It wakes nothing, asks no guest and repairs no row.
- Any reader sees the host's totals. No answer here names an imp, except for the operations and
  files that a warning is about. Only a caller who may read the host sees those.
- `system.features` lists each part's flags. A flag is false when the part is switched off, so a
  field in the schema advertises nothing by itself. When two parts give the same flag, the start
  fails.

### Whether an imp fits

[`createFitReader`](../../../services/daemon/src/core/fits/create-fit-reader.ts) runs every check at
once, and joins the refusals with the governor's
[answer about memory](../core/host-memory.md#would-this-fit).

- Each check answers for one rule, and calls the function that a create calls.
- The reasons come in the order in which a create runs the rules, so a create is refused for the
  first of them.
- A caller who may not make the imp gets the refusal for that as the only reason, because another
  reason could name an imp or a template that the caller can't see.
- Once the [imps API](./imps-api.md) has `pickSettings`, fill `FitAsk` with it, so that a create and
  the answer have the same defaults.
- A new disk is a clone, so it needs no room of its own at first. The answer refuses it for want of
  room only when the reserve is already in use, as a create does.
- The `checkFit` of [images](../services/images.md) answers for a missing image.
  [`create-fit-checks.ts`](../../../services/daemon/src/impd/create-fit-checks.ts) holds the other
  checks until the parts that own them are built. [Network policy](../services/network-policy.md)
  then takes the checks of the policy and the networks. The imps API takes the checks of the name,
  the image's architecture, the disk size and the CPU limit. This feature takes the check of the
  host's free disk.

## Health and warnings

`/health` answers from memory, so a monitor may ask each second. `ready` is true once `isStarted()`
says that `core.start` has returned, and no part's `isReady` says false. A host with warnings is
still `ready`.

A warning is a fault that stays until somebody acts. Each has a code that never changes, so an agent
can choose what to do without reading the log. Its message names no imp, file or operation: those
are in `system.info`.

| Code                | Comes from                                                                   | What ends it                                             |
| ------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------- |
| `WORK_PARKED`       | this feature: open work with the state `parked`                              | install a release that knows the work, or remove the imp |
| `DISK_LOW`          | this feature: less free than twice the reserve                               | clean up, or remove checkpoints and images               |
| `FILES_MISSING`     | images, and [checkpoints](./checkpoints.md)                                  | remove the named entry, or bring its files back          |
| `HOST_NEEDS_REBOOT` | the [watchdog](./watchdog.md) reports a host fault that keeps an imp stopped | put the imps to sleep and reboot the host                |
| `FIREWALL_OFF`      | network policy                                                               | fix the reason it gives                                  |
| `BACKUP_OVERDUE`    | [backups](./backups.md)                                                      | the code of the last failure says                        |
| `MOVE_WAITS`        | [moves](./moves.md#a-wait-that-doesnt-end)                                   | bring back the host that `moves.list` names              |
| `SSH_OFF`           | [SSH](./ssh.md#what-it-keeps)                                                | free the port or repair the key file, and restart impd   |

`WORK_PARKED` and `DISK_LOW` are this feature's own. Parked work is in memory, so the feature reads
it for each answer. The feature looks at the disk in `afterImps`, and then every minute in the loop
`host-warnings`.

`system.info` gives the same warnings. To a caller who may read the host, it also names the parked
operations. An agent reads each one with `operations.get`, which names the imp to remove.

## Cleaning up

```ts
const cleanUp = (by: HostCheck, request: CleanUp, startedBy: Owner) =>
  deps.operations.begin(startedBy, async () => {
    const stored = await deps.transact(async (trx) => {
      const refused = await by(trx); // the right counts in the commit that stores the work
      const work = { input: { ...request }, key: deps.newID(), startedBy };

      return refused ?? deps.operations.start(trx, CLEAN_UP, work);
    });

    return isRefused(stored) ? stored : waitForResult(stored.operationID);
  });
```

- `CLEAN_UP` has the kind `host.clean-up` and one step, `clean`, with the restart rule `rerun`. The
  step runs `files.sweep` and then each part's `cleanUp`, one after another, and gives
  `{ files, <part>: … }`, each a [`Swept`](../../../services/daemon/src/core/drivers/disk/types.ts).
  When one throws, the result names it with its error, and the others still run.
- `waitForResult` waits with `follow` and `list({ id })` until the operation has ended.
- A dry run removes nothing. The input `orphans` is `removesUnknown`: without it, a file or a disk
  that no row names is only listed. `removeSecretFiles` is `removesSecretFiles`, for the value files
  that the secrets service has set aside.
- One clean-up runs at a time, the hourly one included, and the next one waits. It waits for no
  backup, build or move.
- The right is checked in the commit that stores the clean-up. To stop one that waits for its turn,
  cancel its operation.
- A clean-up that runs again after a restart reports what the second run removed, and leaves out
  what the cut run removed before it.
- Every hour the loop `gc` calls `files.sweep` itself, for what a cut left behind. It stores no
  operation, and never removes what no row names.

## Copying the database

`copyDatabase` gives one moment of every table while impd runs, without the columns that a feature
called secret, and with its open operations ended.

1. Take the name from the input, or `imp-<date>-<time>` in UTC. A name has letters, digits, `.`, `_`
   and `-`, and doesn't start with a `.`. Refuse any other with `BAD_REQUEST`, and a name that a
   copy already has with `CONFLICT`.
2. Ask the caller's check in a transaction of its own.
3. Take `withRoom` for twice the size of the database, and write to the `.partial` file.
4. Finish the copy, and answer with the fields in the order of `DatabaseCopy`, because the restore
   script reads them in that order. A copy whose `integrity` isn't `ok` stays, and the caller
   decides.

One copy is made at a time, and the next one waits. `beforeImps` removes each `.partial` file. A
copy has token hashes and access rows. Copies stay until the operator removes them.

## Moving a host to another release

The scripts in `deploy/` do this. `upgrade.sh` comes from the release that the host moves to. It
runs the CLI inside the container, which is of the release that is still running, like its impd. It
waits on operations through that CLI.

| Step of `upgrade.sh`                        | What impd owes it                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| pull the image, and check it fits the host  | nothing                                                                           |
| refuse while a move is open                 | `moves.list`                                                                      |
| refuse while work of a dropped kind is open | `operations.list` of open work, and the kinds that this release drops             |
| put each running imp to sleep, one by one   | the sleep's operation, or why not; the script stops at a refusal                  |
| wait for open work that changes disks       | `operations.list` of open work: creates, restores, growths, removals and captures |
| copy the database                           | `integrity: ok`, or the script stops                                              |
| restart, and wait for `ready`               | [start and stop](../core/start-and-stop.md#ready)                                 |
| print how to go back                        | the old image's name, and the path of the copy                                    |
| count the imps that will boot cold          | the reasons on each imp, by the rule that a wake uses                             |

- Both refusals name the imp and [how to settle it](../route.md#work-that-is-still-open) on the
  release that is running. They come before anything changes, and no flag gets past them. impd
  checks the same at its start, for a host that is upgraded without the script.
- A host on `v9.0.0-rc.16` has no `moves.list`, so the script reads its open moves from the
  database, through the SQLite client in the container.
- The script doesn't wait for other parked work. It prints why the work is parked.
- When a sleep fails, the imps that are already asleep stay asleep, and nothing was replaced.
- An older impd refuses a database that a newer one has migrated. To go back, put the copy in place
  with `restore-db.sh` while impd is stopped. Imps and access return to that moment.
- Before the restart, the script says what going back to the copy can't undo: what was removed since
  stays removed. Such a checkpoint or image then shows `FILES_MISSING`, and such an imp is in
  `error`.
- Before replacing the database, `restore-db.sh` checks every imp ID in the copy against the current
  host's send tickets. Refuse and name the imp if any ticket records a hand-over that the copy lacks
  for that ticket ID. Include moves started after the copy. Count the phases `moved`, `removing` and
  `removed`, even before the target replies. An older release records a hand-over in
  `move_handovers` and `move_send_outcomes` instead, so the script reads those as well, in both
  databases.
- Keep that evidence through each migration and for ever: impd never removes the send ticket of an
  imp that it handed over. If the current database is unreadable or the script cannot establish
  complete history since the copy, refuse automatic rollback. For offline recovery, keep impd
  stopped, prevent each possible owner from starting the affected imps and reconcile ownership
  before enabling one copy of each imp.
- A restored copy has a new event log, so each follower starts again. No open work goes on from it.

## What can arrive in the middle

| Event                  | A clean-up                                  | A database copy               | An upgrade                                       |
| ---------------------- | ------------------------------------------- | ----------------------------- | ------------------------------------------------ |
| impd is killed         | runs again at the next start                | the `.partial` file goes      | before the restart, the old release starts again |
| the caller leaves      | goes on                                     | goes on                       | the script's trap prints the way back            |
| the same request again | runs after the first                        | `CONFLICT` when it has a name | goes on; imps that sleep stay asleep             |
| the disk is full       | frees room                                  | `DISK_FULL`, and no copy      | stops before the restart                         |
| new files appear       | they stay: names are read after the storage | in the copy, or not at all    | nothing                                          |
| a cancel               | ends before the next cleaner                | none                          | none                                             |

## Behaviour kept and changed

| Behaviour                                 | Here                                | Test                                                                         |
| ----------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------- |
| the features measure nothing              | kept                                | "it answers the features without measuring an awake imp"                     |
| `/health` answers while files are missing | kept, and now warns                 | "it keeps /health answering while an artifact has no disk file"              |
| the fields of a copy keep their order     | kept                                | "it answers a copy with its fields in the order a restore script reads them" |
| a copy is for its owner's eyes            | kept                                | "it writes the copy owner-only in an owner-only directory"                   |
| one slow source delays the whole answer   | changed: its section is left out    | the builder writes "it answers without a section that hangs"                 |
| clean-up answers when it has ended        | changed: with an operation          | "it finds the result of a clean-up that a restart cut"                       |
| the info route sums up other parts' facts | changed: each under its part's name | the builder writes "it puts each part's facts under its name"                |

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `deploy/`.

- [x] The answer comes without a section that hangs, and names that section:
      `it gives the healthy host sections while DNS hangs and hardware fails` in
      `features/host-upkeep/build-host-answers.test.ts`
- [x] `system.fits` gives every reason at once when the host is full and the image is missing:
      `it gives every reason that a create would meet` in `impd/create-fit-answer.test.ts`
- [x] `system.fits` uses the same defaults as a create: `it fills a create's defaults` in
      `impd/create-fit-answer.test.ts`
- [x] The host warns of parked work, and the warning goes when the imp is removed:
      `it warns of parked work, and the warning goes when the imp is removed` in
      `features/host-upkeep/create-host-upkeep.test.ts`
- [x] The health answer names no imp: `it puts no name of an imp into the health answer` in
      `features/host-upkeep/create-host-upkeep.test.ts`
- [x] The host is not ready while one part says so:
      `it stays unready while the host or a part is starting ($core, $part)` in
      `api/build-health.test.ts`
- [x] The result of a clean-up that a restart cut is there afterwards:
      `it finds the result of a clean-up that a restart cut` in
      `features/host-upkeep/create-host-upkeep.test.ts`
- [x] `it stores no clean-up for a caller whose right has gone` in
      `features/host-upkeep/create-host-upkeep.test.ts`
- [x] The next start removes a half-written copy:
      `it removes interrupted image tars and partial database copies at startup and keeps finished copies`
      in `impd/create-impd.test.ts`
- [x] Rollback names and refuses a handed-over imp, whether the move began before or after the copy,
      including after source removal, and whichever release's tables record the hand-over. In
      `deploy/restore-db.test.ts`, the test for a send ticket is
      `it names and refuses an imp whose move began $began the copy, with the source $source and the hand-over in a send ticket`.
      Those for the tables of an older release are
      `it refuses a copied open ticket after the target took the imp`,
      `it preserves handovers of other imps across a successful restore and rejects an older copy`
      and `it names a removed imp handed over after the copy and leaves the committed WAL untouched`
- [x] The record of a hand-over outlives any copy:
      `it still knows that it handed an imp over when it starts again a year later` in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] "it refuses an upgrade while a move is open" and "it refuses an upgrade while work of a
      dropped kind is open" pass for `upgrade.sh` and for the start of impd, and change nothing. The
      tests for `upgrade.sh` are
      `it refuses an upgrade while a move is open, names the move and changes nothing` and
      `it refuses, before any imp sleeps, a host with open work that the image cannot finish`, in
      `deploy/upgrade.test.ts`. The tests for the start are
      `it refuses $move, names it and leaves the released database as it was`, in
      `platform/db/migrations/migration-090-claim-image-builders.test.ts`, and
      `it refuses a released database with $journal and an open $kind, names its imp and leaves the files as they were`,
      in `impd/require-no-dropped-work.test.ts`
- [x] Automatic rollback refuses incomplete history and an unreadable current database:
      `it keeps the host stopped on $fault` and
      `it refuses an unreadable current database without replacing it` in
      `deploy/restore-db.test.ts`
- [x] The upgrade test of [step 1 of the route](../route.md#1-tests-that-judge-the-rest) passes from
      `v9.0.0-rc.16`, there and back, with `restore-db.sh`: `testing/e2e-harness/upgrade.sh`, which
      the `upgrade` job of the Main workflow runs
- [ ] The same test passes from `v9.0.0-rc.16` with `upgrade.sh` on the way there. The test runs
      `upgrade.sh` only for a refusal, and starts the new image itself.
