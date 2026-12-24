# Host facts, clean-up, database copies and upgrades

How does an agent learn that a host is healthy, give it room again, and move it to another release?

This is a sketch. Most facts about a host belong to other parts, so this feature owns few of its
own. It joins what they answer, and it owns the two calls that work on the host as a whole: clean-up
and the copy of the database.

```ts
await client.system.fits({ name: 'web', memoryMib: 4096, maxMemoryMib: 4096 });
// { fits: false, reasons: [{ code: 'RAM_BUDGET_EXCEEDED', message: '…' }], sleepsOthers: false }

await client.system.gc({ dryRun: true, waitSeconds: 25 });
// { operationID: 'op_90', state: 'succeeded', result: { files: { removed: […], kept: […] } }, … }
```

## What it needs

```ts
// features/host-upkeep
export interface HostUpkeepNeeds {
  readonly imps: Pick<Imps, 'listImps' | 'readHostMemory' | 'readHostFacts'>;
  readonly files: Pick<Files, 'sweep' | 'readDiskUse' | 'withRoom'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly operations: Pick<Core['operations'], 'start' | 'list'>;
  readonly copyDatabase: Core['copyDatabase'];
  readonly copyFolder: CopyFolder; // adapter: a folder that only impd reads

  // all from the feature list, which knows who answers
  readonly sections: Readonly<Record<string, () => Promise<Json>>>;
  readonly fitRules: readonly ((ask: FitAsk) => Promise<Refused | null>)[];
  readonly warnings: readonly (() => readonly Warning[])[];
  readonly cleaners: Readonly<Record<string, (request: CleanUp) => Promise<Swept>>>;
  readonly flags: Readonly<Record<string, boolean>>;
}

// the input of a create, with its defaults filled in
export type FitAsk = Given<'new'> & { readonly image: string | null };

export interface CleanUp {
  readonly removesUnknown: boolean;
  readonly isDryRun: boolean;
}

// Read from memory. The message says how to end it.
export interface Warning {
  readonly code: string;
  readonly message: string;
}
```

| Procedure             | Who may call it            | Answers                                                       |
| --------------------- | -------------------------- | ------------------------------------------------------------- |
| `GET /health`         | anyone who reaches the API | `status`, `ready`, and the warnings with no name in them      |
| `system.info`         | any reader                 | the facts of this page, and each section                      |
| `system.features`     | any reader                 | `flags`, with nothing measured                                |
| `system.fits`         | whoever may create an imp  | each reason why a create would be refused                     |
| `system.gc`           | `manage` on the host       | an operation, and then what was removed and kept              |
| `system.copyDatabase` | `manage` on the host       | the path, size, last migration, version, time and `integrity` |

It has no table. The operation of a clean-up keeps its result, for as long as impd keeps ended
operations.

## Reading the host

- `system.info` asks all sections at once.
  [Features and wiring](../core/features-and-wiring.md#when-one-answer-has-facts-from-many-parts)
  says what a late one does. So a DNS provider that hangs delays no login.
- It has the host's ID, the figures of `readHostMemory` and `readDiskUse`, the count of imps by
  state, and the versions in `readHostFacts`. It wakes nothing, asks no guest and repairs no row.
- Any reader sees the host's totals. A list of imps in an answer has only those that the caller may
  see.
- A flag says that impd reads a field. Two say that the host has something on, `secretIdentity` and
  `moveSets`, and their owners give them. Each feature lists its own flags, so a new field in the
  schema advertises nothing by itself.

```ts
const readFit = async (ask: FitAsk) => {
  const [memory, { room }, ...others] = await Promise.all([
    needs.imps.readHostMemory(ask),
    needs.files.readDiskUse(),
    ...needs.fitRules.map((rule) => rule(ask)),
  ]);

  const noRoom =
    room.freeBytes < room.reservedBytes ? buildRefused('DISK_FULL', 'the reserve is in use') : null;

  const reasons = [memory.fit, noRoom, ...others].filter((each) => isRefused(each));

  return {
    fits: reasons.length === 0,
    reasons,
    sleepsOthers: memory.fit === 'after-sleep',
    freeMemoryMib: memory.totalMib - memory.usedMib - memory.keptMib,
    freeDiskBytes: Math.max(0, room.freeBytes - room.reservedBytes),
  };
};
```

A new disk is a clone, so it needs no room of its own at first. It is refused only when the reserve
is already in use, as a create is. A network rule or a missing image comes from `fitRules`.

## Warnings

A warning is a fault that stays until somebody acts. Each has a code that never changes, so an agent
can choose what to do without reading the log.

| Code                | Comes from                                 | What ends it                                             |
| ------------------- | ------------------------------------------ | -------------------------------------------------------- |
| `WORK_PARKED`       | `operations.list`, counted by this feature | install a release that knows the work, or remove the imp |
| `DISK_LOW`          | `readDiskUse`, looked at every minute      | clean up, or remove checkpoints and images               |
| `FILES_MISSING`     | the images and checkpoints features        | remove the named entry, or restore it                    |
| `HOST_NEEDS_REBOOT` | the watchdog, after a fault in the kernel  | put the imps to sleep and reboot the host                |
| `FIREWALL_OFF`      | network policy                             | fix the reason it gives                                  |
| `BACKUP_OVERDUE`    | [backups](./backups.md)                    | the code of the last failure says                        |

`/health` answers from memory, so a monitor may ask each second. The names of imps, files and
operations are in `system.info`, for a caller with a token. A host with warnings is still `ready`.

## Cleaning up

```ts
const cleanUp = (by: HostCheck, request: CleanUp, key: string, startedBy: Json) =>
  needs.transact(async (trx) => {
    const refused = await by(trx); // the right counts in the commit that stores the work

    return refused ?? needs.operations.start(trx, CLEAN_UP, { ...request }, key, startedBy);
  });
```

- The work runs each cleaner, and their answers are its result. The first is
  [`files.sweep`](../core/files-and-checkpoints.md#what-removes-files). The secrets service gives
  another, for value files that it has set aside.
- Its step may run twice, so a kill repeats it at the next start. A dry run removes nothing.
- It removes a file or a disk that no row names only with `orphans: true`, and a secret's file only
  with `removeSecretFiles: true`.
- One clean-up runs at a time, and the next one waits. It waits for no backup, build or move.
- Every hour a loop calls `files.sweep` itself, for what a cut left behind. It stores no operation,
  and never removes what no row names.

## Copying the database

`copyDatabase` gives one moment of every table while impd runs, without the columns that a feature
called secret, and with its open operations ended.

1. Refuse a name that a copy has, with `CONFLICT`.
2. Reserve twice the size of the database, and write to a `.partial` file that only impd can read.
3. Check the copy, rename it, and answer with the fields in a fixed order, because the restore
   script reads them so.

`beforeImps` removes each `.partial` file. A copy has token hashes and access rows, so its folder
has mode `0700`. Copies stay until the operator removes them.

## Moving a host to another release

The scripts in `deploy/` do this, and impd only answers them.

| Step of `upgrade.sh`                       | What impd owes it                                                                  |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| pull the image, and check it fits the host | nothing                                                                            |
| put each running imp to sleep, one by one  | `imps.sleep` answers when it's done or says why not; the script stops at a refusal |
| copy the database                          | `integrity: ok`, or the script stops                                               |
| restart, and wait for `ready`              | [start and stop](../core/start-and-stop.md#ready)                                  |
| print how to go back                       | the old image's name, and the path of the copy                                     |
| count the imps that will boot cold         | the reasons on each imp, by the rule that a wake uses                              |

- An older impd refuses a database that a newer one has migrated. To go back, put the copy in place
  with `restore-db.sh` while impd is stopped. Imps and access return to that moment.
- A restored copy has a new event log, so each follower starts again. No open work goes on from it.
- `list`, `sleep`, `info` and `system copy-database` keep their names, and the fields that the
  scripts read, for one release after a change. The script of one release meets the impd of another.

## What can arrive in the middle

| Event                  | A clean-up                                  | A database copy               | An upgrade                                       |
| ---------------------- | ------------------------------------------- | ----------------------------- | ------------------------------------------------ |
| impd is killed         | runs again at the next start                | the `.partial` file goes      | before the restart, the old release starts again |
| the caller leaves      | goes on                                     | goes on                       | the script's trap prints the way back            |
| the same request again | with the same key, the same operation       | `CONFLICT` when it has a name | goes on; imps that sleep stay asleep             |
| the disk is full       | frees room                                  | `DISK_FULL`, and no copy      | stops before the restart                         |
| new files appear       | they stay: names are read after the storage | in the copy, or not at all    | nothing                                          |
| a cancel               | ends before the next cleaner                | none                          | none                                             |

## Behaviour kept and changed

| Behaviour                                 | Here                             | Test                                                                         |
| ----------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| the features measure nothing              | kept                             | "it answers the features without measuring an awake imp"                     |
| `/health` answers while files are missing | kept, and now warns              | "it keeps /health answering while an artifact has no disk file"              |
| the fields of a copy keep their order     | kept                             | "it answers a copy with its fields in the order a restore script reads them" |
| a copy is for its owner's eyes            | kept                             | "it writes the copy owner-only in an owner-only directory"                   |
| one slow source delays the whole answer   | changed: its section is left out | the builder writes "it answers without a section that hangs"                 |
| clean-up answers when it has ended        | changed: with an operation       | the builder writes "it finds the result of a clean-up that a restart cut"    |
| the info route sums up other parts' rows  | dropped: each owner answers      | the types of `sections`                                                      |

## Where this strains

- This feature knows the names of many facts through its records of functions. The feature list
  holds that knowledge, and the folder has none of it. A section that nobody passes is absent from
  the answer, and the output schema must allow that.

## Builder decides

- the names of the sections, and which figures stay at the top level of `system.info`
- the words of each warning, and the threshold of `DISK_LOW`

## Done when

- [ ] "it answers without a section that hangs", and names that section
- [ ] "it gives every reason that a create would meet", with a full host and a missing image
- [ ] "it warns of parked work", and the warning goes when the imp is removed
- [ ] "it puts no name of an imp into the health answer"
- [ ] "it finds the result of a clean-up that a restart cut"
- [ ] "it stores no clean-up for a caller whose right has gone"
- [ ] "it removes a half-written copy at the next start"
- [ ] The upgrade and roll-back suites in `deploy/` pass against this release and the one before.
