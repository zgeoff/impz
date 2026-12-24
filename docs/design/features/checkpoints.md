# Saving an imp's disk, and going back to it

How does a caller save an imp's disk under a name, go back to it, and decide when it may go?

A checkpoint is a set of [saved files](../core/files-and-checkpoints.md) that this feature holds for
an imp. The hold is the whole record: it carries the label, and while it stays the files stay. The
core copies the disk and puts it back. This feature adds the names, the budget and the pins.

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
  needs.operations.begin(call.startedBy, () =>
    needs.imps.withImp(call, async (held) => {
      const refusal = pickRefusal(await list(call.id), held.imp.diskBytes, label);

      if (refusal !== null) {
        return refusal; // the guest is still untouched
      }

      const saved = await held.capture({
        kind: 'checkpoint',
        hold: { holder: holds.buildHolder(call.id), ...(label !== null && { label }) },
        disk: 'synced', // wakes a sleeping imp, and leaves it awake
      });

      return isRefused(saved) ? saved : record(call.id, saved.files);
    }),
  );

// The row says that the event was written. The checkpoint exists without it.
const record = (id: ImpID, files: SavedFiles) =>
  needs.transact(async (trx) => {
    const imp = await needs.imps.writeImp(trx, { id, by: 'impd' }, {});

    if (isRefused(imp)) {
      return imp;
    }

    await tables.putFor(trx, imp, 'checkpoints', { filesID: files.id });
    await needs.events.append(trx, {
      kind: 'CheckpointAdded',
      impID: id,
      body: { checkpointID: files.id },
    });

    return toCheckpoint(files);
  });
```

```ts
export interface Checkpoint {
  readonly id: FilesID;
  readonly impID: ImpID;
  readonly label: string | null;
  readonly diskBytes: number;
  readonly createdAtMs: number;
  readonly digest: string | null; // null until the files are sealed
}

interface CheckpointTables {
  readonly own: { readonly checkpoint_pins: Pin };
  readonly perImp: { readonly checkpoints: { readonly impID: ImpID; readonly filesID: FilesID } };
}

// outlives the imp, so it keeps what a list has to show after the imp has gone
interface Pin {
  readonly key: string; // of its hold: one for each caller
  readonly filesID: FilesID;
  readonly impID: ImpID;
  readonly impName: string;
  readonly pinnedBy: string;
}

export interface CheckpointNeeds {
  readonly imps: Pick<Imps, 'readImp' | 'withImp' | 'writeImp'>;
  readonly files: Pick<Files, 'listFiles' | 'holdFiles' | 'dropFiles'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly openHolds: Core['openHolds'];
  readonly events: Pick<Core['events'], 'append'>;
  readonly operations: Pick<Core['operations'], 'begin'>;
  readonly limits: { readonly count: number; readonly bytes: number }; // 0 turns one off
}
```

`list` is `listFiles({ holder: holds.buildHolder(id) })`. So a checkpoint that was deleted, but that
a pin or a fork still keeps, is no longer in it.

## Going back

```ts
const restoreCheckpoint = (call: CheckpointCall, ref: string) =>
  needs.operations.begin(call.startedBy, () =>
    needs.imps.withImp(call, async (held) => {
      const checkpoint = await findCheckpoint(call.id, ref); // an ID or a label

      return checkpoint === null
        ? buildRefused('NOT_FOUND', `no checkpoint ${ref} of this imp`)
        : held.restore(checkpoint.id);
    }),
  );
```

The core does the rest, and
[survives a kill at any point](../core/life.md#a-restore-killed-anywhere). The imp keeps its ID,
settings, grants, [leases](./leases.md) and every checkpoint, newer ones too. An imp that ran or
slept boots, and a stopped one stays stopped.

## Deleting and pinning

```ts
const removeCheckpoint = (call: { id: ImpID; by: Check }, checkpoint: Checkpoint) =>
  needs.transact(async (trx) => {
    const imp = await needs.imps.writeImp(trx, call, {}); // the caller's check, and no claim

    if (isRefused(imp)) {
      return imp;
    }

    await needs.files.dropFiles(trx, { holder: holds.buildHolder(call.id) }, checkpoint.id);
    await tables.removeFor(trx, imp, 'checkpoints', { filesID: checkpoint.id });
    await needs.events.append(trx, {
      kind: 'CheckpointRemoved',
      impID: call.id,
      body: { checkpointID: checkpoint.id },
    });

    return null;
  });

// when an imp goes, its checkpoints go in the same commit, and the pins stay
const beforeStop = async (imp: Imp, stop: StopNotice): Promise<Rows | null> =>
  stop.to === 'gone'
    ? (trx) => needs.files.dropFiles(trx, { holder: holds.buildHolder(imp.id) })
    : null;
```

A pin is a second hold on the same files, with the key `pin:<caller>`, and a row in
`checkpoint_pins`. The two commit together, after the same `writeImp` that checks the caller. A pin
matters only once the checkpoint is deleted or its imp is gone, because impd never removes the
checkpoint of a living imp by itself.

## Procedures

| Procedure                           | Answers                              | Refuses with                                                   |
| ----------------------------------- | ------------------------------------ | -------------------------------------------------------------- |
| `checkpoints.create`                | an operation                         | `CHECKPOINT_BUDGET`, `LABEL_TAKEN`, `DISK_FULL`, `FREEZE_LOST` |
| `checkpoints.restore`               | an operation                         | `NOT_FOUND`, `VM_ALIVE`, `DISK_FULL`                           |
| `checkpoints.remove`                | done, with no operation              | `NOT_FOUND`                                                    |
| `checkpoints.list`, `listDetails`   | the list; details add pin and digest |                                                                |
| `checkpoints.pin`, `unpin`          | done                                 | `NOT_FOUND`                                                    |
| `checkpoints.listKept`, `unpinKept` | pins whose checkpoint or imp is gone | `NOT_FOUND`                                                    |

Each refusal says how to get past it. `CHECKPOINT_BUDGET` carries the count, the bytes, both limits
and the oldest checkpoint. `LABEL_TAKEN` carries the ID that has the label, so a caller that lost
its answer and asks again finds the checkpoint it made.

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
      const missing = await needs.files.holdFiles(trx, files, hold);

      if (missing !== null) {
        return missing;
      }

      await markAdded(trx, imp, files); // the row and the event, as record() writes them
    }

    return from.path === 'move' && value.pins > 0
      ? [{ what: `${value.pins} pins`, why: 'a pin stays on its host' }]
      : [];
  },
  rules: { fork: 'silent', move: 'carry', backup: 'carry' },
});
```

- The files are on the host before the imp is made, under the same IDs. `write` holds them in the
  commit that inserts the imp.
- It passes over the budget: an imp must not lose a checkpoint because it moved.
- [Forks](./forks.md) ask for one thing more, `findCheckpoint(id, ref)`, through the feature list.

## Constraints

- The budget is 64 checkpoints and 1 TiB for each imp, unless the operator sets it. Bytes count each
  checkpoint's full disk size. Nothing is removed to make room: the call is refused.
- The budget is read inside the turn, so two calls at once can't both pass it.
- A label is unique for its imp. One that starts with `cp-`, or has the form of an ID, is refused.
- A checkpoint holds the disk alone: no memory, settings or grants.
- A caller drops only its own pin. One that manages the host drops any.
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

`afterImps` reads the files that this feature holds. It writes the missing row and event of each
checkpoint. It drops the hold of an imp that no longer exists, and of a pin with no row.

## Where it strains

- **The row can't commit with the capture,** because `held.capture` takes no rows. So the hold is
  the truth, and the row is only the mark that the event was written. A repair at start closes the
  gap.
- **A disk that resets at each stop** fits in a feature of its own, for the root disk. Its
  `beforeStop` gives a row that commits with the stop, `beforeStart` refuses while that row is
  there, and `held.restore` puts the clean files in place. A start in that moment is refused, where
  a user would want it to wait. A second drive needs the core and the drivers to change.

## What stays and what changes

| Behaviour                                              |                                                  | Held by the test             |
| ------------------------------------------------------ | ------------------------------------------------ | ---------------------------- |
| Labels, the budget, the pins and each caller's own pin | kept                                             | `checkpoint-service.test.ts` |
| The label `sleep` is reserved                          | dropped: sleeping memory has a holder of its own | new                          |
| Leases stay after a restore                            | kept                                             | new                          |
| A checkpoint gets a new ID when its imp moves          | changed: it keeps the ID of its files            | new                          |

## Builder decides

- the wording of refusals, and how a pin's key is made from a caller
- whether `listDetails` stays apart from `list`

## Designer's calls and assumptions

- A start writes the event of a checkpoint that a kill left without one. Turned down: a capture
  under a passing hold that a second commit renames, which would let the operation succeed before
  the checkpoint exists.

## Open questions

- The owner settles when checkpoints that rotate come, with a budget of their own from which the
  oldest goes first. The `checkpoints` row gets a column for the kind, and `pickRefusal` becomes the
  place that picks what to remove. Until then every checkpoint is kept until somebody removes it.

## Done when

- [ ] "it takes a checkpoint of a sleeping imp, and leaves it awake"
- [ ] "it writes one event for a checkpoint whose commit a kill cut off"
- [ ] "it refuses the 65th checkpoint before it freezes the guest, and names the oldest"
- [ ] "it answers a repeated label with the ID that has it"
- [ ] "it keeps a pinned checkpoint after its imp is removed, and drops the others in that commit"
- [ ] "it restores by label, and keeps newer checkpoints"
- [ ] "it brings more checkpoints than the budget allows along in a move"
- [ ] "it drops only the caller's own pin"
