# Making a new imp from another one

How does a caller get a second imp that starts where another one is, and leaves the first alone?

A fork captures its source into [saved files](../core/files-and-checkpoints.md), and then creates an
imp from them. Each step has one imp's turn, and the source is free again before the fork exists.
[The definition](../core/the-imp.md) says what the fork brings along, so this feature lists no
field.

| From               | Files                              | The source                                  | The fork                       |
| ------------------ | ---------------------------------- | ------------------------------------------- | ------------------------------ |
| the disk           | a `synced` capture                 | woken if it sleeps, and frozen for the copy | boots                          |
| a checkpoint       | the checkpoint's own               | not touched                                 | boots                          |
| the running memory | a `synced` capture with its memory | must be running, and pauses for the copy    | sleeps; its first wake goes on |

## The call

```ts
const fork = await forkImp({
  callID: 'c-19',
  caller,
  source: id,
  checkpoint: null,
  hasMemory: false,
  given: { name: 'web-2' },
});
// { impID: 'imp-52', operationID: 'op-88', left: [{ what: 'secret npm', why: 'not yours to give' }] }
```

```ts
// features/forks
const forkImp = async (request: ForkRequest): Promise<Fork | Refused> => {
  const hold = { holder: holds.buildHolder(request.callID) };

  try {
    const source = await (request.checkpoint === null
      ? captureSource(request, hold)
      : readCheckpoint(request, request.checkpoint));

    return isRefused(source) ? source : await createFork(request, source);
  } finally {
    await needs.transact(async (trx) => {
      await needs.files.dropFiles(trx, hold); // the fork has its own holds by now

      return null;
    });
  }
};

// in the source's turn: what it is, and then its files
const captureSource = (request: ForkRequest, hold: Hold): Promise<Source | Refused> => {
  const by = needs.access.checkImp(request.caller, { scope: 'manage', isCopied: true });

  return needs.imps.withImp(
    { id: request.source, by, signal: request.caller.ended },
    async (held) => {
      if (request.hasMemory && held.imp.state !== 'running') {
        return buildRefused(
          'NOT_RUNNING',
          'a fork with memory needs a running imp: start it first',
        );
      }

      const copy = await exportSource(request.source, 'impd');

      if (isRefused(copy)) {
        return copy;
      }

      // refused before the pause when another imp couldn't wake with this memory
      const hasMemory = request.hasMemory && 'for-another-imp';
      const saved = await held.capture({ kind: 'fork', hold, disk: 'synced', hasMemory });

      return isRefused(saved) ? saved : { copy, files: saved.files.id };
    },
  );
};

// no turn, and no wait: the files are there, and createImp refuses when they have gone since
const readCheckpoint = async (request: ForkRequest, ref: string): Promise<Source | Refused> => {
  const by = needs.access.checkImp(request.caller, { scope: 'manage', isCopied: true });
  const files = await needs.findCheckpoint(request.source, ref);
  const copy = await exportSource(request.source, by);

  if (isRefused(copy)) {
    return copy;
  }

  return files === null
    ? buildRefused('NOT_FOUND', `no checkpoint ${ref} of this imp`)
    : { copy, files: files.id };
};

const exportSource = (id: ImpID, by: Check | 'impd') =>
  needs.transact(async (trx) => {
    const imp = await needs.imps.writeImp(trx, { id, by }, {});

    return isRefused(imp) ? imp : needs.imps.exportImp(trx, imp, 'fork');
  });
```

The fork and its grants then land in one commit:

```ts
const createFork = async (request: ForkRequest, source: Source): Promise<Fork | Refused> => {
  const { project, labels } = source.copy.definition;
  const { caller } = request;
  const grantsLeft: Left[] = [];

  const made = await needs.imps.createImp({
    from: {
      copy: source.copy,
      given: { project, labels, ...request.given, owner: caller.principal.id },
    },
    by: needs.access.checkCreate(caller),
    files: source.files,
    start: request.hasMemory ? 'sleeping' : 'running',
    startedBy: caller.principal.id,
    also: async (trx, fork) => {
      const now = await needs.imps.readImp(request.source, trx);
      const refusal = await refuseChangedSource(trx, now, source.copy, caller);

      if (refusal !== null) {
        return refusal; // so there is no fork
      }

      const mayGrant = await needs.access.readGrantable(trx, caller);
      grantsLeft.push(...(await needs.copyGrants(trx, request.source, fork, mayGrant)));

      return null;
    },
  });

  return isRefused(made)
    ? made
    : { impID: made.id, operationID: made.operationID, left: [...made.left, ...grantsLeft] };
};
```

```ts
export interface ForkRequest {
  readonly callID: string; // new for each call
  readonly caller: Caller;
  readonly source: ImpID;
  readonly checkpoint: string | null; // an ID or a label
  readonly hasMemory: boolean; // refused together with a checkpoint
  readonly given: {
    readonly name: string;
    readonly project?: string | null; // the source's when absent, none when null
    readonly labels?: Readonly<Record<string, string>>;
  };
}

interface Source {
  readonly copy: ImpCopy<'fork'>;
  readonly files: FilesID;
}

export interface Fork {
  readonly impID: ImpID;
  readonly operationID: string;
  readonly left: readonly Left[]; // what the fork doesn't have, such as a grant
}

export interface ForkNeeds {
  readonly imps: Pick<
    Imps,
    'readImp' | 'findNameClash' | 'withImp' | 'writeImp' | 'exportImp' | 'createImp'
  >;
  readonly files: Pick<Files, 'listFiles' | 'dropFiles'>;
  readonly transact: Core['transact'];
  readonly openHolds: Core['openHolds'];
  readonly access: Pick<Access, 'checkImp' | 'checkCreate' | 'readGrantable'>;
  readonly copyGrants: CopyGrants; // from secrets and grants
  readonly findCheckpoint: (id: ImpID, ref: string) => Promise<SavedFiles | null>; // from checkpoints
}
```

The feature has no table, hook, loop or part. It has one procedure, `imps.fork`, which answers with
the operation of the create and the list of what was left. The feature list gives it
`findCheckpoint` from [checkpoints](./checkpoints.md).

## Constraints

- The fork is of the moment of the copy. A change to the source after that, such as a stricter
  egress policy, is the source's alone.
- The transaction that makes the fork decides whether the caller may still copy the source as it is
  now and create the fork, and which grants it may give.
- When the source has gone, or has another project or other labels than its copy,
  `refuseChangedSource` answers `SOURCE_CHANGED`, and nothing is left.
- [Grants](../services/secrets-and-grants.md) are there before the fork's first process runs. One
  that can't come is in `left`, and never fails the fork.
- Checkpoints, leases, sessions, public exposure and network memberships stay with the source.
- A capture of a sleeping source needs host memory for its wake, and may put idle imps to sleep.
- A source in a claim, such as a move's, is refused in its owner's words.
- The call asks `findNameClash` first, so a taken name costs no copy. The create checks again.

## When something arrives in the middle

| Event                       | Before the create commits                                      | After it                                               |
| --------------------------- | -------------------------------------------------------------- | ------------------------------------------------------ |
| impd is killed              | no fork; the next start resumes the source and drops the files | the fork is finished, with its grants                  |
| the caller leaves           | the fork is still made                                         | the same                                               |
| a cancel                    | there is no operation to cancel yet                            | undone, and no imp is left                             |
| the name is taken meanwhile | refused after the copy, and the files go                       |                                                        |
| the source is removed       | it waits for the capture; then `SOURCE_CHANGED`                | no effect: the core holds what the fork's disk needs   |
| the disk is full            | `DISK_FULL` before the guest is touched                        | the core undoes the create                             |
| the boot fails              |                                                                | the fork stays in `error`, with the reason on it       |
| the same request again      | a second copy, then `NAME_TAKEN`                               | `NAME_TAKEN`, with the ID of the imp that has the name |

`beforeImps` drops every hold of this feature, because no call is left that could use the files.

## Where it strains

- **The operation comes late.** Its ID exists once the copy is made, not once the work is stored. So
  the copy is a silent part of the call. A fork with memory writes all of it first, and declares
  `answersWithin: { hours: 1 }`. Turned down: stored work around both steps. It can't keep the
  caller's rights, so a cut fork could not finish anyway.
- **A fork of several imps with their private network** gets this far today: capture each source in
  its own turn, then create the forks with `start: 'stopped'`, and add each to the new network in
  `also`. When one is refused, remove those that were made. Their disks are then from different
  moments. One moment for all needs a call in the core that takes several turns without waiting, or
  none. Nothing here has to change for it.

## What stays and what changes

| Behaviour                                                    |                                      | Held by the test             |
| ------------------------------------------------------------ | ------------------------------------ | ---------------------------- |
| A source that changed project or labels refuses the fork     | kept                                 | `checkpoint-service.test.ts` |
| The disk is copied while the source is paused for its memory | kept                                 | `make-memory-fork.test.ts`   |
| Exec streams of the source end when its memory is copied     | kept                                 | `make-memory-fork.test.ts`   |
| A fork reports the grants that it didn't get                 | kept                                 | `create-imp-routes.test.ts`  |
| Grants are copied after the fork has booted                  | changed: in the commit that makes it | new                          |

## Builder decides

- the wording of refusals, and whether the three sources share a file

## Designer's calls and assumptions

- A fork from memory refuses a sleeping source, as today. The core could give the memory that it
  sleeps with, and this feature would only drop a check.
- `imps.fork` takes no retry key, as today: the name already stops a second fork.
- Assumption: the core undoes a pause that a kill cut, before anything else starts. Check it with
  the real driver before the old memory fork goes.

## Done when

- [ ] "it holds one imp at a time", with the guard against nested turns on
- [ ] "it leaves the source as it was when impd is killed at each point of a fork"
- [ ] "it leaves a whole fork with its grants, or no fork, when impd is killed at each write"
- [ ] "it gives a fork the ports, CPU settings and egress policy of its source"
- [ ] "it makes no fork when the caller loses its rights during the copy"
- [ ] "it forks a checkpoint while the source is busy, and the source notices nothing"
- [ ] "it gives a memory fork its own machine ID before its network opens", on real Firecracker
- [ ] No saved file of this feature is left after any of these.
