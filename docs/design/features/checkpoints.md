# Saving an imp's disk, and going back to it

How does a caller save an imp's disk under a name, go back to it, and decide when it may go?

A checkpoint is a set of [saved files](../core/files-and-checkpoints.md) that this feature holds for
an imp. The hold is the whole record. It carries the label, and the files stay as long as it does.
The core copies the disk and puts it back. This feature adds the names, the budget and the pins.

## Taking one

```ts
// features/checkpoints
interface CheckpointCall {
  readonly id: ImpID;
  readonly by: Check;
  readonly signal: Stop;
  readonly startedBy: Owner; // the caller's issuer and subject
}

const createCheckpoint = (call: CheckpointCall, label: string | null) =>
  deps.operations.begin(call.startedBy, () =>
    deps.imps.withImp(call, async (held) => {
      const refusal = pickRefusal(await listCheckpoints(call.id), held.imp.diskBytes, label);

      if (refusal !== null) {
        return refusal; // the guest is still untouched
      }

      const saved = await held.capture({
        kind: 'checkpoint',
        hold: { holder: holds.buildHolder(call.id), ...(label !== null && { label }) },
        disk: 'synced', // wakes a sleeping imp, and leaves it awake
      });

      return isRefused(saved) ? saved : recordAdded(call.id, saved.files);
    }),
  );

// The row says that the event was written. The checkpoint exists without it.
const recordAdded = (id: ImpID, files: SavedFiles) =>
  deps.transact(async (trx) => {
    const imp = await deps.imps.writeImp(trx, { id, by: 'impd' }, {});

    if (isRefused(imp)) {
      return imp;
    }

    const checkpoint = toCheckpoint(id, files);
    await markAdded(trx, imp, checkpoint);

    return checkpoint;
  });

const markAdded = async (trx: Trx, imp: WritableImp, checkpoint: Checkpoint) => {
  await tables.putFor(trx, imp, 'checkpoints', { filesID: checkpoint.id });
  await deps.events.append(trx, {
    kind: 'CheckpointAdded',
    impID: imp.id,
    body: { checkpoint: { ...checkpoint } },
  });
};
```

```ts
export interface Checkpoint {
  readonly id: FilesID;
  readonly impID: ImpID;
  readonly label: string | null;
  readonly diskBytes: number;
  readonly createdAtMs: number;
}

interface CheckpointTables {
  readonly own: { readonly checkpoint_pins: Pin }; // 'outlives'
  readonly perImp: {
    // 'part'; primary key: filesID and impID
    readonly checkpoints: { readonly impID: ImpID; readonly filesID: FilesID };
  };
}

// primary key: caller and filesID; it stays when the imp goes
interface Pin {
  readonly caller: string; // the kind and the name of whoever pinned it
  readonly filesID: FilesID;
  readonly impID: ImpID; // to show whose disk it was
}

export interface CheckpointDeps {
  readonly imps: Pick<Imps, 'withImp' | 'writeImp' | 'listImps' | 'readImp'>;
  readonly files: Pick<Files, 'listFiles' | 'holdFiles' | 'dropFiles'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly openHolds: Core['openHolds'];
  readonly events: Pick<Core['events'], 'append'>;
  readonly operations: Pick<Core['operations'], 'begin'>;
  readonly access: Pick<Access, 'checkHost'>; // for an unpin
  readonly limits: { readonly count: number; readonly bytes: number }; // 0 turns one off
}
```

`listCheckpoints` reads `listFiles({ holder: holds.buildHolder(id) })`, newest first, and takes the
label from this feature's own entry in `SavedFiles.holds`. So the list leaves out a removed
checkpoint, even while a pin or a fork keeps its files.

## Going back

```ts
const restoreCheckpoint = (call: CheckpointCall, ref: string) =>
  deps.operations.begin(call.startedBy, () =>
    deps.imps.withImp(call, async (held) => {
      const checkpoint = await findCheckpoint(call.id, ref); // an ID or a label

      return checkpoint === null
        ? buildRefused('NOT_FOUND', `no checkpoint ${ref} of this imp: list its checkpoints`)
        : held.restore(checkpoint.id);
    }),
  );
```

The core does the rest, and
[survives a kill at any point](../core/life.md#a-restore-killed-anywhere). It also says when the
guest [needs a new identity](../core/files-and-checkpoints.md#whose-identity-a-disk-holds). The imp
keeps its ID, settings, grants, [leases](./leases.md) and every checkpoint, newer ones too. An imp
that ran or slept boots, and a stopped one stays stopped. When the boot is refused for memory, the
restore has happened and the imp is `stopped`. When the boot fails, the imp is in `error`.

## Removing and pinning

```ts
// When an imp goes, its checkpoints go in the commit that deletes its row, and the pins stay. The
// followers hear of the imp, and of no checkpoint.
const beforeStop = async (imp: Imp, stop: StopNotice): Promise<Rows | null> =>
  stop.to === 'gone'
    ? (trx) => deps.files.dropFiles(trx, { holder: holds.buildHolder(imp.id) })
    : null;
```

- **A removal** waits for the imp's turn, because a restore reads the files of its checkpoint
  without a hold of its own. Then it is one transaction. `writeImp` checks the caller, and refuses
  while the imp is claimed. The same transaction drops the hold and the row, and writes a
  `CheckpointRemoved` event with the checkpoint.
- **A pin** is a second hold on the same files, with the key `pin:<caller>`, and a row in
  `checkpoint_pins`. The two commit together, after the same `writeImp` that checks the caller. When
  the files are on their way out, `holdFiles` refuses, and the answer is `NOT_FOUND`.
- Pinning twice changes nothing, and neither does unpinning what isn't pinned.
- A pinned checkpoint outlives its imp. One without a pin goes with its imp. impd never removes the
  checkpoint of a living imp by itself, so a pin matters only once the checkpoint was removed or its
  imp is gone.
- **Kept** means pinned, with no hold for its imp any more. `listKept` finds these in
  `checkpoint_pins`.

## Procedures

The input names the imp by `name`, and the checkpoint by its ID or its label.

| Procedure                  | Access               | Answers                                  | Refuses with                                                                                                     |
| -------------------------- | -------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `checkpoints.create`       | `manage` on the imp  | `Changed<Checkpoint>`                    | `BAD_REQUEST`, `CHECKPOINT_BUDGET_EXCEEDED`, `CONFLICT`, `DISK_FULL`, `FREEZE_LOST`, `VM_ALIVE`, those of a wake |
| `checkpoints.restore`      | `manage` on the imp  | `Changed` of the whole imp               | `VM_ALIVE`, `DISK_FULL`, `FILES_MISSING`, `INVALID_STATE`                                                        |
| `checkpoints.remove`       | `manage` on the imp  | `Changed`, done, with no operation       | none                                                                                                             |
| `checkpoints.list`         | `read` on the imp    | each `Checkpoint`                        | none                                                                                                             |
| `checkpoints.listDetails`  | `read` on the imp    | the same, with `pinned` and `digest`     | none                                                                                                             |
| `checkpoints.pin`, `unpin` | `manage` on the imp  | `{}`                                     | none                                                                                                             |
| `checkpoints.listKept`     | `read` on the host   | details, with `originImpID` and no label | none                                                                                                             |
| `checkpoints.unpinKept`    | `manage` on the host | `{}`                                     | none                                                                                                             |

- Each call that names a checkpoint also refuses with `NOT_FOUND`. `digest` is null until the files
  are sealed.
- "Those of a wake" are the codes of [host memory](../core/host-memory.md), and what a `beforeStart`
  refuses with.
- `CHECKPOINT_BUDGET_EXCEEDED` says which limit is full, how much is used, the setting that changes
  it, and the oldest checkpoint to remove. Its data is
  `{ budget: 'count' | 'bytes', used, limit, requested }`. `requested` is what the new checkpoint
  needs, which shows why a byte limit with room left refuses it.
- `CONFLICT` is for a label that is taken, and carries the ID that has it as `checkpointID`. So a
  caller that lost its answer and asks again finds the checkpoint it made.
- `create` and `restore` go on when the caller leaves. `create` may not be repeated without a label.
- Each call on the imp but the two lists is refused while the imp is claimed.

`listWarnings` gives `FILES_MISSING` while a checkpoint or a pin has files with `isMissing`, such as
after a copy of the database was put back. The message has the count, and says to remove each one
that `system.info` names. A restore of such a checkpoint is refused with `FILES_MISSING`, before the
guest is touched. The feature has no field on an imp and no gauge.

## How checkpoints travel

An imp's checkpoints are a [part](../core/the-imp.md#parts-what-features-add-to-a-copy) of its copy.
So a move and a backup send them, and neither knows what a checkpoint is.

```ts
type Travelling = {
  // oldest first
  readonly list: readonly { readonly files: FilesID; readonly label: string | null }[];
  readonly pins: number; // these stay behind, and the answer says so
};

const part = definePart<Travelling>({
  name: 'checkpoints',
  initial: { list: [], pins: 0 },
  parse: parseTravelling,
  files: (value) => value.list.map((each) => each.files),
  read: readTravelling,
  write: async (trx, imp, value, from) => {
    for (const { files, label } of value.list) {
      const hold = { holder: holds.buildHolder(imp.id), ...(label !== null && { label }) };
      const missing = await deps.files.holdFiles(trx, files, hold);

      if (missing !== null) {
        return missing;
      }

      const [saved] = await deps.files.listFiles({ id: files }, trx);

      if (saved !== undefined) {
        await markAdded(trx, imp, toCheckpoint(imp.id, saved));
      }
    }

    return from.path === 'same' && value.pins > 0
      ? [{ what: `${value.pins} pins`, why: 'a pin stays on its host' }]
      : [];
  },
  rules: { twin: 'silent', same: 'carry', kept: 'carry' },
});
```

- The files are on the host before the imp is made, under the same IDs. Whoever sends them passes on
  their `origin` and `wasPending`, so this part doesn't.
- The part ignores the budget, because an imp must not lose a checkpoint when it moves.
- [Forks](./forks.md) gets `findCheckpoint(id, ref)` through the feature list. Nothing else of this
  feature is exported.

## Start-up

`afterImps` reads all saved files once, and looks at the holds that carry this feature's name:

1. For a checkpoint of a living imp with no row, it writes the row and the event.
2. It drops the holds of an imp that no longer exists.
3. It drops a pin's hold that has no row, and removes a pin's row whose files no longer exist.

Then, and every 10 minutes in the loop `checkpoint-files`, it counts the checkpoints whose files are
missing, for the warning.

## Constraints

- The budget is 64 checkpoints and 1 TiB for each imp. `IMP_CHECKPOINT_MAX_COUNT` and
  `IMP_CHECKPOINT_MAX_BYTES` set it. Bytes count each checkpoint's full disk size. Nothing is
  removed to make room: the call is refused.
- The budget and the label are read inside the turn, so two calls at once can't both pass.
- A label is unique for its imp. One that starts with `cp-`, as the ID of a checkpoint does, is
  refused with `BAD_REQUEST`.
- A checkpoint holds the disk alone: no memory, settings or grants.
- A caller drops only its own pin. One that manages the host, by `access.checkHost`, drops every pin
  of the checkpoint.
- A moved or restored imp has its checkpoints, and no pins.

## When something arrives in the middle

| Event                          | While one is taken                                               | While one is restored                       |
| ------------------------------ | ---------------------------------------------------------------- | ------------------------------------------- |
| impd is killed during the copy | no checkpoint; the operation says failed, and never copies again | the core finishes it                        |
| impd is killed after the copy  | the checkpoint is there; the next start writes its row and event | the core finishes it                        |
| the caller leaves              | goes on; `operations.list` for the imp gives its end             | the same                                    |
| a cancel                       | undone while it copies                                           | undone before the swap, `TOO_LATE` after it |
| the imp is claimed or parked   | refused with the claim's words, or `PARKED`                      | the same                                    |
| the imp is removed             | the removal waits for the turn, and then drops the checkpoint    | the removal waits                           |
| a program is started in it     | waits for the turn                                               | the same                                    |

## What stays and what changes

| Behaviour                                              |                                                  | Held by the test             |
| ------------------------------------------------------ | ------------------------------------------------ | ---------------------------- |
| Labels, the budget, the pins and each caller's own pin | kept                                             | `create-checkpoints.test.ts` |
| Leases stay after a restore                            | kept                                             | new                          |
| Taking and restoring one answer when done              | changed: with an operation                       | new                          |
| The label `sleep` is reserved                          | dropped: sleeping memory has a holder of its own | new                          |
| A checkpoint gets a new ID when its imp moves          | changed: it keeps the ID of its files            | new                          |

## Open questions

- The owner settles when to add checkpoints that rotate, with a budget of their own from which the
  oldest goes first. Until then every checkpoint is kept until somebody removes it.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] A checkpoint of a sleeping imp is taken, and leaves it awake:
      `it takes a checkpoint of a sleeping imp and leaves it awake` in
      `features/checkpoints/create-checkpoints.test.ts`
- [x] A checkpoint whose commit a kill cut off gets one event:
      `it publishes one checkpoint and one event after a cut at %s` in
      `core/capture/create-synced-disk-capture.test.ts` and
      `it settles an API checkpoint after impd is killed at $cut` in
      `core/capture/create-capture-operation.test.ts`
- [x] `it refuses the 65th checkpoint before it freezes the guest, and names the oldest` in
      `features/checkpoints/create-checkpoints.test.ts`
- [x] `it answers a repeated label with the ID that has it` in
      `features/checkpoints/create-checkpoints.test.ts`
- [ ] "it keeps a pinned checkpoint after its imp is removed, and drops the others in that commit"
- [ ] "it drops the checkpoints of a stopped imp that is removed"
- [x] A checkpoint is restored by its label, and newer checkpoints stay:
      `it restores the checkpoint that the label names, and keeps the files of a newer one` in
      `features/checkpoints/create-checkpoints.test.ts`
- [x] The imp stays stopped when the boot after a restore is refused for memory:
      `it records a refusal before boot and leaves the restored disk stopped` in
      `core/life/restore/create-restore-operation.test.ts`
- [ ] "it warns of a checkpoint whose files are gone, and refuses to restore it"
- [ ] "it brings more checkpoints than the budget allows along in a move"
- [x] A caller drops only its own pin:
      `it drops only the pin of its caller when the caller is limited to some imps` in
      `features/checkpoints/create-checkpoints.test.ts`
