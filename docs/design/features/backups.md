# Copies kept elsewhere, and restores

How does an imp get into a backup while it runs, and how does it come back whole on this host or
another?

This is a sketch. A backup reads imps through the core's own calls: [export](../core/the-imp.md) for
what an imp is, and capture for its disk. So a new field of an imp, or a new feature with rows about
one, is in the next backup with no change here. A restore downloads first and makes the imp last, so
no half-restored imp ever exists.

```ts
await client.backups.run({ waitSeconds: 10 });
// { operationID: 'op_81', state: 'running', result: null, error: null }

await client.backups.restore({ name: 'web', as: 'web-recovered' });
await client.backups.restore({ all: true, at: new Date('2027-01-05T06:00:00Z') });
```

## What it needs

```ts
// features/backups
export interface BackupNeeds {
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
  readonly files: Pick<Files, 'holdFiles' | 'openFiles' | 'createFiles' | 'dropFiles' | 'withRoom'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly openHolds: Core['openHolds'];
  readonly operations: Pick<Core['operations'], 'start'>;
  readonly copyDatabase: Core['copyDatabase'];
  readonly repository: Repository; // adapter: restic, with a password file and storage credentials

  // from the feature list: what a whole host has besides imps, in the order to bring it back
  readonly hostParts: readonly HostPart[];
}

// Images and templates, then secrets without values, then tokens.
export interface HostPart {
  readonly name: string;

  // whether it goes only into a backup that has the database copy
  readonly isSensitive: boolean;
  readonly read: (
    trx: Trx,
  ) => Promise<{ readonly value: Json; readonly files: readonly FilesID[] }>;

  // What is here already wins. Answers what it could not bring.
  readonly restore: (value: Json, fetch: FetchDisk) => Promise<readonly Left[]>;
}

// Writes one disk of the backup to a path. "path" comes from the manifest.
export type FetchDisk = (path: string, to: string) => Promise<void>;
```

| Table           | Kind | Holds                                                                             |
| --------------- | ---- | --------------------------------------------------------------------------------- |
| `backup_runs`   | own  | one row for each run, restore, prune and check: when, how it ended, its report    |
| `open_restores` | own  | the restore of a whole host that hasn't finished: its snapshot and the time asked |

The procedures are `backups.run`, `backups.restore`, `backups.check` and `backups.list`. The first
three need `manage` on the host, since a backup holds every imp, and answer with an operation. The
feature has no hook and no part of its own.

## One imp in a run

```ts
const RUN = { holder: holds.buildHolder('run') };

const copyImp = (id: ImpID) =>
  needs.imps.tryWithImp({ id, by: 'impd' }, async (held) => {
    const known = await needs.transact(async (trx) => {
      const imp = await needs.imps.writeImp(trx, { id, by: 'impd' }, {});

      if (isRefused(imp)) {
        return imp;
      }

      const copy = await needs.imps.exportImp(trx, imp, 'backup');

      if (isRefused(copy)) {
        return copy;
      }

      // such as its checkpoints; they stay until the upload has ended
      for (const each of copy.files) {
        await needs.files.holdFiles(trx, each, RUN);
      }

      return { copy };
    });

    if (isRefused(known)) {
      return known;
    }

    const disk = await held.capture({ kind: 'backup', hold: RUN, disk: 'best-effort' });

    return isRefused(disk) ? disk : { ...known, ...disk, state: held.imp.state };
  });
```

1. Take every shown imp in turn. When it doesn't run, and `diskChangedAtMs` isn't later than the
   copy that the last run kept, use that copy again: restic finds the same path and reads nothing.
   Leave out one with `isBackedUp: false`, and record its ID, project and name as excluded. One that
   is busy or claimed is skipped with the reason. Nothing waits for an imp, and nothing wakes one.
2. Read and hold the files of each host part.
3. Open all the files under one folder that is the same in every run, and write the manifest.
4. Upload with no imp held. Then close the files and drop every hold of `RUN`.
5. Store the time of the run. Then forget old snapshots.

A run succeeds although imps are missing from it. Its report names each one, and so does the
manifest.

```ts
// The manifest is a stored format. A newer impd reads every older version.
interface ManifestV2 {
  readonly version: 2;
  readonly imps: readonly {
    readonly id: ImpID;
    readonly copy: Json; // ImpCopy.toJson()
    readonly state: State; // when the disk was copied
    readonly isSynced: boolean;
    readonly disk: SavedDisk;
    readonly files: readonly SavedDisk[]; // those that the copy names, oldest first
  }[];
  readonly excluded: readonly Pick<Imp, 'id' | 'project' | 'name'>[];
  readonly hostParts: Readonly<Record<string, Json>>;
}

interface SavedDisk {
  readonly id: FilesID; // kept by a restore, since the copy names it
  readonly path: string; // each disk is alone in a folder
  readonly diskBytes: number;
  readonly createdAtMs: number;
}
```

## Restoring one imp

```ts
const RESTORE = { holder: holds.buildHolder('restore') };

const restoreImp = async (saved: SavedImp, as: string | null) => {
  const copy = needs.imps.parseCopy('backup', saved.copy);

  if (isRefused(copy)) {
    return copy;
  }

  const name = as ?? copy.definition.name;

  // before hours of download: its name, and the addresses of its services. The create checks again.
  const clash = await needs.imps.findNameClash([{ ...copy.definition, name }]);

  if (clash !== null) {
    return clash;
  }

  const fetched = await fetchDisks(saved); // the files of the copy in order, then the disk, under RESTORE

  if (isRefused(fetched)) {
    return fetched;
  }

  const isOriginalHere = (await needs.imps.readImp(saved.id)) !== null;

  return needs.imps.createImp({
    from: { copy, given: { name, needsNewIdentity: isOriginalHere } },
    by: 'impd',
    ...(!isOriginalHere && { id: saved.id }),
    files: fetched,
    start: 'stopped',
    also: async (trx) => {
      await needs.files.dropFiles(trx, RESTORE);

      return null;
    },
  });
};
```

- `fetchDisks` downloads one disk at a time to a scratch file in `withRoom`, clones the disk before
  it as `base`, and writes only the 16 KiB pieces that differ. So checkpoints share blocks as they
  did. A disk whose ID is still here is held and not downloaded: saved files never change.
- The grants, the policy, the checkpoints and the imp land in one commit. What the copy could not
  bring is in `left`, and the report passes it on.
- The imp gets a new identity when it starts, while the one it came from is here, under any name.
- The newest snapshot that has the imp, at or before the time asked, is used. When a snapshot
  between says that the imp was excluded, the restore is refused, and never falls back to an older
  disk.
- An imp comes back although its image can't. Its disk is whole without it.

## Restoring a whole host

A host that has imps refuses it, unless the caller says `merge` or repeats an unfinished one.

1. Store the snapshot in `open_restores`. Until its row goes, no snapshot is forgotten.
2. Bring back each host part, in order, so that a grant finds its secret.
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
- A run is due by the time since the last good one, 6 hours unless set, so a restart delays nothing.
  The loop looks every 5 minutes. After a failed run it waits 5 minutes, then twice as long each
  time, up to the interval.
- Keep 24 hourly, 7 daily and 4 weekly snapshots. Prune daily, and check 5% of the data weekly.
- Forgetting that fails after a good upload is a warning in the report, and makes no second run.
- `IMP_BACKUP_FORGET=false` turns off forgetting and pruning, for a key that may not delete.
- The database copy and the sensitive host parts go along only with `IMP_BACKUP_DATABASE=true`.
- restic runs at the lowest priority, with no variable of impd's but its own, and under one fixed
  host name. It removes only locks that restic calls stale.

A run is stored as an operation so that a caller has something to follow. Its one step has the
restart rule `fail`: a cut run isn't resumed, and falls due again.

## Faults that an agent can act on

`backups.list` gives the snapshots, the last run, prune and check with their reports, and an
unfinished restore. `BACKUP_OVERDUE` is among the host's [warnings](./host-upkeep.md#warnings).

| Code                     | Means                                              | What to do                                 |
| ------------------------ | -------------------------------------------------- | ------------------------------------------ |
| `REPOSITORY_LOCKED`      | another process has it; the message names the host | wait, or end that process                  |
| `REPOSITORY_UNREACHABLE` | the storage or its credentials refuse              | fix the setting; the next look tries again |
| `DISK_FULL`              | no room for a copy or a download                   | [clean up](./host-upkeep.md#cleaning-up)   |
| `INTERRUPTED`            | impd stopped in the middle                         | nothing for a run; repeat a restore        |
| `NAME_TAKEN`             | an imp here has the name, or a service's address   | restore with `as`                          |

## What can arrive in the middle

| Event                    | A run                                                | A restore                                          |
| ------------------------ | ---------------------------------------------------- | -------------------------------------------------- |
| impd is killed, or stops | lost, its holds go at the start, and it is due again | the imp in progress never existed; the others stay |
| the imp is removed       | skipped, or its held copy still goes up              | nothing                                            |
| the same request again   | waits its turn, and runs                             | leaves what is here, and brings back the rest      |
| the disk fills           | that imp is skipped                                  | that imp fails, and its files go                   |
| a cancel                 | the upload ends; the snapshot doesn't exist          | ends before the next imp; those that are back stay |
| clean-up of the host     | nothing: the files are held                          | nothing                                            |

## Behaviour kept and changed

| Behaviour                                                  | Here                             | Test                                                                        |
| ---------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------- |
| freeze a running imp, never wake one, copy when that fails | kept                             | `backup-service.test.ts`                                                    |
| a repeat goes on with the snapshot it began with           | kept                             | `run-restore.test.ts`                                                       |
| an imp of the same name is never taken for another         | kept: every call is by ID        | `backup-service.test.ts`                                                    |
| the fields of a copy are listed here                       | dropped, for `exportImp`         | the core's "it carries every carried field through a move and a backup"     |
| clean-up waits for the upload                              | dropped: holds protect the files | "it uploads a backup for an hour while clean-up runs, and loses nothing"    |
| a restore's imp exists while it downloads                  | changed: it appears whole        | the builder writes "it leaves no imp when a restore is killed at any write" |
| an unchanged disk isn't read again on XFS                  | kept, on ZFS too                 | the builder measures a run over 50 sleeping imps                            |

## Where this strains

- **It keeps a copy between runs.** The copy of an imp that doesn't run stays under a hold of its
  own, so its old blocks take room until the next run.

## Builder decides

- the layout of the tree below its folder, the restic arguments, and the wording of reports
- how a snapshot's tags narrow the search for a name

## Designer's calls and assumptions

- A run answers with an operation, and is still not resumed. The alternative is a call that stays
  silent for hours.
- **Assumed:** `openFiles` gives the same files the same path in each run. The builder checks it
  with two runs over one checkpoint, and restic must read nothing the second time.
- impd reads version 1 of the manifest for as long as retention keeps such a snapshot. An adapter
  turns it, with its database copy, into version 2.

## Accepted risks

- A grant or a token that was revoked after the backup comes back with it. The report lists what
  came back, and the operator revokes it again.
- An unfinished restore stops all forgetting, so the repository grows. `backups.list` shows it. Any
  finished restore of the whole host ends it.

## Done when

- [ ] "it puts a new field of an imp into a backup with no change here"
- [ ] "it skips a busy imp and a moving one, and waits for neither"
- [ ] "it keeps a checkpoint that is removed during the upload"
- [ ] "it leaves no imp when a restore is killed at any write"
- [ ] "it goes on with the backup it began with" and "it forgets nothing until the restore ends"
- [ ] "it gives a copy beside its original a new identity"
- [ ] "it refuses an excluded imp, and uses no older snapshot"
- [ ] "it restores from a version 1 snapshot"
- [ ] "it makes no second run when only the forgetting failed"
