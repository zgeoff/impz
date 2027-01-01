# Copies kept elsewhere, and restores

An imp goes into a backup while it runs, and comes back whole on this host or another.

A backup reads imps through the core's own calls: [export](../core/the-imp.md) for what an imp is,
and capture for its disk. So a new field of an imp, or a new feature with rows about one, is in the
next backup with no change here. A restore downloads first and makes the imp last, so no
half-restored imp ever exists.

```ts
await client.backups.run({ waitSeconds: 10 });
// { operationID: 'op_81', state: 'running', result: null, error: null }

await client.backups.restore({ name: 'web', as: 'web-recovered' });
await client.backups.restore({ all: true, at: new Date('2027-01-05T06:00:00Z') });
```

| Procedure         | Who may          | Answers with                                                                                      |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| `backups.run`     | manages the host | an operation; its result is the report                                                            |
| `backups.restore` | manages the host | an operation; its result names each imp that came back, was left alone or failed, and each `Left` |
| `backups.check`   | manages the host | an operation; `subset` is the share of the data to read                                           |
| `backups.list`    | reads the host   | the snapshots, the last run, prune and check with their reports, an unfinished restore            |

An operation of this feature is on no imp, so whoever cancels it must manage the host.

## What it needs

```ts
// features/backups
export interface BackupDeps {
  readonly imps: Pick<
    Imps,
    | 'listImps'
    | 'readImp'
    | 'findNameClash'
    | 'tryWithImp'
    | 'writeImp'
    | 'exportImp'
    | 'parseCopy'
    | 'createImp'
  >;
  readonly files: Pick<
    Files,
    'listFiles' | 'holdFiles' | 'openFiles' | 'createFiles' | 'dropFiles' | 'withRoom'
  >;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly openHolds: Core['openHolds'];
  readonly operations: Pick<Core['operations'], 'start' | 'begin' | 'list'>;
  readonly copyDatabase: Core['copyDatabase'];
  readonly stopping: Stop;
  readonly nowMs: () => number;
  readonly log: Log;

  // from images, secrets and grants, and access, in this order
  readonly hostParts: readonly HostPart[];

  // adapter: restic; null when no repository is set
  readonly repository: Repository | null;
  readonly settings: BackupSettings;
}

export interface Snapshot {
  readonly id: string;
  readonly atMs: number;
  readonly tags: readonly string[];
}

export interface Repository {
  readonly upload: (
    folder: string,
    tags: readonly string[],
    signal: Stop,
  ) => Promise<{ readonly snapshotID: string; readonly addedBytes: number } | Refused>;
  readonly listSnapshots: () => Promise<readonly Snapshot[] | Refused>;
  readonly readManifest: (snapshotID: string) => Promise<Json | Refused>;
  readonly download: (
    from: { readonly snapshotID: string; readonly path: string },
    to: string,
    signal: Stop,
  ) => Promise<Refused | null>;
  readonly forget: (keep: BackupSettings['keep']) => Promise<Refused | null>;
  readonly prune: () => Promise<Refused | null>;
  readonly check: (subset: string) => Promise<Refused | null>;
}

export interface BackupSettings {
  readonly intervalMs: number;
  readonly keep: { readonly hourly: number; readonly daily: number; readonly weekly: number };
  readonly forgets: boolean;
  readonly hasDatabase: boolean;
}
```

| Table           | Kind | Holds                                                                             |
| --------------- | ---- | --------------------------------------------------------------------------------- |
| `backup_runs`   | own  | one row for each run, restore, prune and check: when, how it ended, its report    |
| `open_restores` | own  | the restore of a whole host that hasn't finished: its snapshot and the time asked |

It declares its `procedures`, one loop, its operations, `beforeImps`, the flag `backups` and
`listWarnings`. It has no hook and no part. The host parts are of the type
[`HostPart`](../../../services/daemon/src/core/definition/host-part.ts): images and templates, then
the definitions of secrets with no value, then tokens.

| Setting                                             | Unless set                                              |
| --------------------------------------------------- | ------------------------------------------------------- |
| `IMP_BACKUP_REPOSITORY`, `IMP_BACKUP_PASSWORD_FILE` | backups are off                                         |
| `IMP_BACKUP_INTERVAL_S`                             | 21600, which is 6 hours                                 |
| `IMP_BACKUP_KEEP`                                   | 24 hourly, 7 daily and 4 weekly snapshots               |
| `IMP_BACKUP_FORGET`                                 | on; off for a key that may not delete                   |
| `IMP_BACKUP_DATABASE`                               | off: no copy of the database and no sensitive host part |
| `IMP_BACKUP_CPUS`, `IMP_BACKUP_MEMORY_MIB`          | 2 and 512, for restic                                   |

## One imp in a run

```ts
const RUN = { holder: holds.buildHolder('run') };
const KEPT = (id: ImpID) => ({ holder: holds.buildHolder(`kept/${id}`) });

const copyImp = (id: ImpID) =>
  deps.imps.tryWithImp({ id, by: 'impd' }, async (held) => {
    const known = await deps.transact(async (trx) => {
      const imp = await deps.imps.writeImp(trx, { id, by: 'impd' }, {});

      if (isRefused(imp)) {
        return imp;
      }

      const copy = await deps.imps.exportImp(trx, imp, 'kept');

      if (isRefused(copy)) {
        return copy;
      }

      // such as its checkpoints; they stay until the upload has ended
      for (const each of copy.files) {
        const missing = await deps.files.holdFiles(trx, each, RUN);

        if (missing !== null) {
          return missing;
        }
      }

      return { copy };
    });

    if (isRefused(known)) {
      return known;
    }

    const kept = await findKept(held.imp); // its disk hasn't changed since the last run

    const disk = kept ?? (await held.capture({ kind: 'backup', hold: RUN, disk: 'best-effort' }));

    return isRefused(disk) ? disk : { ...known, ...disk, state: held.imp.state };
  });
```

1. In one transaction, read each host part, hold its files and list the imps. The parts come before
   any imp, so no old grant goes in beside a secret that is bound anew during the run.
2. Take every shown imp in turn. Leave out one with `isBackedUp: false`, and record it as excluded.
   Skip one that is busy, claimed or refused, and record the reason. A run never waits for an imp,
   and never wakes one.
3. Open all the files under one folder that is the same in every run, and write the manifest there.
4. Upload with no imp held. Then close the files.
5. In one commit, store the run, move the kept copies and drop every hold of `RUN`.
6. Forget old snapshots.

**The kept copy.** For each imp that didn't run, step 5 moves the hold `KEPT(id)` to the copy that
went up. It also drops the kept copy of an imp that ran, is gone or is excluded: `listFiles` with
the kind `backup` shows them, with the key of each hold. A skipped imp keeps the copy it had.
`findKept` answers with that copy, held for `RUN` too, when the imp isn't running and its disk
revision matches the copy. The revision advances on a disk change even if the clock moves backward.
restic then finds the same path and reads nothing. The old blocks of an imp that sleeps take room
until the next run. When an upload fails, every kept copy stays as it was.

A run succeeds even when imps are missing from it. Its report and the manifest name each one.

## The manifest

It is a stored format. A newer impd reads every older version, for good.

```ts
interface ManifestV2 {
  readonly version: 2;
  readonly imps: readonly {
    readonly id: ImpID;
    readonly copy: Json; // ImpCopy.toJson()
    readonly state: State; // when the disk was copied
    readonly isSynced: boolean; // a kept copy: true, unless the imp sleeps
    readonly disk: SavedDisk;
    readonly files: readonly SavedDisk[]; // those that the copy names, oldest first
  }[];
  readonly excluded: readonly Pick<Imp, 'id' | 'project' | 'name'>[];
  readonly skipped: readonly (Pick<Imp, 'id' | 'project' | 'name'> & { readonly why: string })[];

  // by the name of the part
  readonly hostParts: Readonly<
    Record<string, { readonly value: Json; readonly files: readonly SavedDisk[] }>
  >;

  // null unless the operator asks for it; no restore of an imp needs it
  readonly database: { readonly path: string; readonly sizeBytes: number } | null;
}

interface SavedDisk {
  readonly id: FilesID; // kept by a restore, since the copy names it
  readonly path: string; // each disk is alone in a folder
  readonly origin: ImpID | null;
  readonly wasPending: boolean;
  readonly diskBytes: number;
  readonly usedBytes: number | null; // the blocks in use; null when version 1 has no count
  readonly createdAtMs: number;
}
```

A restore reserves room by `usedBytes`, because a disk is mostly holes.

One adapter turns version 1 into this shape. Where version 1 has no `origin` or no `usedBytes`, it
writes null, and `wasPending` comes from its `identityResetPending`. It turns version 1's `images`
into the host part of images.

Version 1 keeps tokens and the definitions of secrets only in its copy of the database. When the
snapshot has that copy, a restore of the whole host reads the host parts of secrets and access from
it, and skips the values of secrets as for any other snapshot. Without it, the report says that
neither came back.

## Restoring one imp

```ts
const RESTORE = { holder: holds.buildHolder('restore') };

const restoreImp = async (saved: SavedImp, as: string | null) => {
  const copy = deps.imps.parseCopy('kept', saved.copy);

  if (isRefused(copy)) {
    return copy;
  }

  const name = as ?? copy.definition.name;

  // before hours of download: its name, and the addresses of its services. The create checks again.
  const clash = await deps.imps.findNameClash([{ ...copy.definition, name }]);

  if (clash !== null) {
    return clash;
  }

  const fetched = await fetchDisks(saved); // the files of the copy in order, then the disk, under RESTORE

  const isOriginalHere = (await deps.imps.readImp(saved.id)) !== null;

  const made = isRefused(fetched)
    ? fetched
    : await deps.imps.createImp({
        from: {
          copy,
          given: {
            name,

            // a fork that never woke still has the identity of its source
            needsNewIdentity: isOriginalHere || copy.definition.needsNewIdentity,
          },
        },
        by: 'impd',
        ...(!isOriginalHere && { id: saved.id }),
        files: fetched,
        start: 'stopped',
        also: async (trx) => {
          await deps.files.dropFiles(trx, RESTORE);

          return null;
        },
      });

  if (isRefused(made)) {
    await deps.transact((trx) => deps.files.dropFiles(trx, RESTORE)); // "also" didn't run
  }

  return made;
};
```

- `fetchDisks` downloads one disk at a time to a scratch file in `withRoom`, clones the disk before
  it as `base`, and writes only the 16 KiB pieces that differ. So checkpoints share blocks as they
  did. `createFiles` gets `origin`, `wasPending` and `createdAtMs` from the manifest.
- A disk whose ID is still here is held and not downloaded: saved files never change. When those
  files have lost their disk, or a clean-up is removing them, the restore downloads the disk into
  files with a new ID.
- A copy beside its original holds the same checkpoint files as the original, under the same IDs.
  Each imp has [a hold of its own](./checkpoints.md), so a removal on one leaves the other's list
  whole.
- The grants, the policy, the checkpoints and the imp land in one commit. What the copy could not
  bring is in `left`, and the report passes it on.
- A restore uses the newest snapshot that has the imp, at or before the time asked. It passes over a
  snapshot that skipped the imp. When a snapshot excluded the imp, the restore is refused, and never
  falls back to an older disk.
- An imp comes back even when its image can't, because its disk is whole without the image. When the
  image is here under any name, the imp uses it and no name is added.

## Restoring a whole host

A host that has imps refuses it, unless the caller says `merge` or repeats an unfinished one.

1. Parse every host part. One that this host can't read refuses the restore before it changes
   anything. Then store the snapshot in `open_restores`. No snapshot is forgotten while its row is
   there.
2. Bring back each host part, in order, so that a grant finds its secret. A part answers with the
   names of what came back, for the report, and with what it could not bring.
3. Restore each imp that isn't here, matched by ID, one after another. A failure is reported, and
   the next one goes on. An imp that is here is never changed.
4. Remove the row when nothing has failed.

**Killed at the seventh of twelve imps.** Six are back and may be in use. The seventh has no row,
because its files weren't complete, and `beforeImps` drops what `RESTORE` held. The operation ends
as failed, with the code `INTERRUPTED` and the words "run the same restore again". The repeat reads
the snapshot in `open_restores`, although this host may have made a newer one since, and brings back
the other six. impd never repeats it by itself.

## Timers and the repository

- Runs, restores, checks and prunes take turns in one queue. A caller's right is checked when it
  asks and again when its turn comes.
- A run is due by the time since the last good one, so a restart delays nothing. The loop looks
  every 5 minutes. After a failed run it waits 5 minutes, then twice as long each time, up to the
  interval.
- The loop prunes daily, and checks 5% of the data weekly.
- Forgetting that fails after a good upload is a warning in the report, and makes no second run.
- restic runs at the lowest priority, with no variable of impd's but its own, and under one fixed
  host name. It removes only locks that restic calls stale.

Each run, restore or check that a caller asks for is a stored operation of one step, so that the
caller has something to follow. The step has the restart rule `fail`, so cut work isn't resumed. A
run or a check falls due again. A restore waits until somebody asks for it again.

A run, a check or a prune on the schedule stores no operation, because nobody waits for its answer.
It stays in the log.

## Refusals and warnings

`listWarnings` gives `BACKUP_OVERDUE` when no run has succeeded for two intervals. Its message has
the code of the last failure. It leaves out the error, which can name the repository, because
`/health` shows a warning to a caller with no token.

| Code                     | Means                                                                 | What to do                                 |
| ------------------------ | --------------------------------------------------------------------- | ------------------------------------------ |
| `PRECONDITION_FAILED`    | backups are off; the host has imps; or the snapshot excluded this one | the message says which, and how to go on   |
| `NOT_FOUND`              | no snapshot at or before that time has the imp                        | pick another time, from `backups.list`     |
| `CONFLICT`               | an imp here has the name, or a service's address                      | restore with `as`                          |
| `REPOSITORY_LOCKED`      | another process has it; the message names the host                    | wait, or end that process                  |
| `REPOSITORY_UNREACHABLE` | the storage or its credentials refuse                                 | fix the setting; the next look tries again |
| `UNREADABLE_COPY`        | a newer impd wrote this backup                                        | upgrade this host                          |
| `DISK_FULL`              | no room for a copy or a download                                      | [clean up](./host-upkeep.md#cleaning-up)   |
| `INTERRUPTED`            | impd stopped in the middle                                            | nothing for a run; repeat a restore        |

## What can arrive in the middle

| Event                    | A run                                                | A restore                                                          |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------ |
| impd is killed, or stops | lost, its holds go at the start, and it is due again | the imp in progress never existed, or it is whole; the others stay |
| the imp is removed       | skipped, or its held copy still goes up              | nothing                                                            |
| the same request again   | waits its turn, and runs                             | leaves what is here, and brings back the rest                      |
| the disk fills           | that imp is skipped                                  | that imp fails, and its files go                                   |
| a cancel                 | the upload ends; the snapshot doesn't exist          | ends before the next imp; those that are back stay                 |
| clean-up of the host     | nothing: the files are held                          | nothing                                                            |
| backups are switched off | ends as it would have; no new one starts             | the same                                                           |

## Behaviour kept and changed

| Behaviour                                                  | Here                             | Test                                                                     |
| ---------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------ |
| freeze a running imp, never wake one, copy when that fails | kept                             | `create-backup-service.test.ts`                                          |
| a repeat goes on with the snapshot it began with           | kept                             | `run-restore.test.ts`                                                    |
| an imp of the same name is never taken for another         | kept: every call is by ID        | `create-backup-service.test.ts`                                          |
| `backup` is set when an imp is made, and never after       | kept                             | the update of the [imps API](./imps-api.md) has no such field            |
| the fields of a copy are listed here                       | dropped, for `exportImp`         | the core's "it carries every carried field through a move and a backup"  |
| clean-up waits for the upload                              | dropped: holds protect the files | "it uploads a backup for an hour while clean-up runs, and loses nothing" |
| a restore's imp exists while it downloads                  | changed: it appears whole        | `run-restore.test.ts`                                                    |
| a restored checkpoint gets a new ID                        | changed: it keeps the ID it had  | `create-backup-service.test.ts`                                          |
| an unchanged disk isn't read again on XFS                  | kept, on ZFS too                 | "it reads nothing of a sleeping imp the second time"                     |
| a run, a restore and a check answer when they have ended   | changed: with an operation       | `create-backups.test.ts`                                                 |

## Builder decides

- the layout of the tree below its folder, the restic arguments, and the wording of reports
- how a snapshot's tags narrow the search for a name

## Designer's calls and assumptions

- A run answers with an operation, and is still not resumed. The alternative is a call that stays
  silent for hours.
- `BACKUP_OVERDUE` waits for two intervals, so one failed run warns nobody.
- **Assumed:** restic reads nothing of a file whose path, size and times are the same. The builder
  checks it with two runs over one checkpoint.

## Accepted risks

- A grant or a token that was revoked after the backup comes back with it. The report lists what
  came back, and the operator revokes it again.
- An unfinished restore stops all forgetting, so the repository grows. `backups.list` shows it. Any
  finished restore of the whole host ends it.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] A backup takes every field of an imp that the core knows, and a restore brings each back, with
      no list of fields here:
      `#restoreBackup brings back every carried field of an imp, each with a value other than its default`
      in `features/backups/create-backup-service.test.ts`. The list of cold boots starts empty, as
      [the rule for a kept copy](../core/the-imp.md) says.
- [x] A version 1 snapshot that has a database copy brings back its tokens and the definitions of
      its secrets. Without a copy, impd reports that no token or secret came back:
      `#restoreBackup reads the backup written by v9.0.0-rc.16`, for each release, and
      `#restoreBackup says that no token or secret came back when the backup of an old release has no database copy`
      in `features/backups/run-restore.test.ts`
- [x] A run skips a busy imp and a moving one, and waits for neither:
      `#runBackup leaves out an imp another job holds, without waiting on it` and
      `#runBackup leaves out an imp that is moving to another host, without waiting on it` in
      `features/backups/create-backup-service.test.ts`
- [x] A run is restored on an empty host with its templates, secrets and tokens, and the restore
      names each imp that the run skipped:
      `#restoreBackup brings a run back on an empty host with its templates, secrets and tokens, and names each imp that the run skipped`
      in `features/backups/create-backup-service.test.ts`
- [x] A checkpoint that is removed during the upload stays until the upload ends:
      `#runBackup uploads intact copies while a requested cleanup removes an orphan` in
      `features/backups/create-backup-service.test.ts`
- [x] A run keeps one copy of a sleeping imp until the next run, and none of an imp that is gone:
      `#runBackup keeps one copy of a sleeping imp between runs, and none of an imp that is gone` in
      `features/backups/create-backup-service.test.ts`
- [x] A restored imp has its checkpoints under the IDs they had, and no file that is still here is
      downloaded:
      `#restoreBackup restores the disk and checkpoints newest first, each checkpoint under the ID it had`
      and `#restoreBackup downloads no file that this host still has` in
      `features/backups/create-backup-service.test.ts`
- [x] A copy beside its original lists the checkpoints of the original, and downloads none of them:
      `#restoreBackup gives a copy beside its imp the original’s checkpoints, downloading none of them`
      in `features/backups/create-backup-service.test.ts`
- [x] A restore that is killed at any write before the commit that makes the imp leaves no imp and
      no files. One that is killed from that commit on leaves the whole imp:
      `#restoreBackup leaves no imp and no files when impd is killed at point 1` and the points
      after it, in `features/backups/run-restore.test.ts`
- [x] No files are held after a restore was refused:
      `#restoreBackup holds no files after a restore was refused` in
      `features/backups/run-restore.test.ts`
- [x] A restore of all imps goes on with the backup that it began with, and nothing is forgotten
      until it ends:
      `#restoreBackup goes on with the backup a cut-off restore read when the host has backed itself up since`
      and `#runBackup forgets no backup while a restore of all imps is unfinished` in
      `features/backups/run-restore.test.ts`
- [x] A copy beside its original gets a new identity:
      `#restoreBackup gives a copy restored beside its imp a new ID and guest identity` in
      `features/backups/create-backup-service.test.ts`
- [x] A fork that never woke gets an identity of its own when another host restores it:
      `#restoreBackup gives a fork that never woke an identity of its own on another host` in
      `features/backups/run-restore.test.ts`
- [x] An excluded imp is refused, and no older snapshot is used:
      `#restoreBackup refuses a project imp that the newest backup leaves out, not restoring an older copy`
      in `features/backups/create-backup-service.test.ts`
- [x] An imp that the newest snapshot skipped is found in an older one:
      `#restoreBackup finds an imp that the newest backup skipped in an older one` in
      `features/backups/run-restore.test.ts`
- [x] A version 1 snapshot, written out by the test, is restored with no database copy:
      `#restoreBackup recovers the disk, image and checkpoint from a version 1 backup without a database`
      in `features/backups/create-backup-service.test.ts`
- [x] A version 1 snapshot that an old release wrote, kept as a sample, is restored with no database
      copy:
      `#restoreBackup says that no token or secret came back when the backup of an old release has no database copy`
      in `features/backups/run-restore.test.ts`
- [x] A run whose forgetting alone failed is not made a second time:
      `#runScheduled waits for the next run interval when forget fails after upload` in
      `features/backups/create-backup-service.test.ts`
- [x] A backup uploads for an hour of the test's clock while clean-up runs, and loses nothing:
      `#runBackup uploads intact copies while a requested cleanup removes an orphan` in
      `features/backups/create-backup-service.test.ts`
- [x] The second run reads nothing of a sleeping imp, with the real restic on XFS and on ZFS:
      `it reads nothing of a sleeping imp the second time` in
      `services/daemon/e2e/journey-backups-asleep.test.ts` and in
      `services/daemon/e2e/journey-backups.zfs.test.ts`
