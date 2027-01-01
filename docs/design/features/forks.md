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
const fork = await client.imps.fork({ source: 'web', name: 'web-2', waitSeconds: 25 });
// { operationID: 'op_88', state: 'succeeded', error: null, result: {
//     id: 'imp-52', name: 'web-2', state: 'running', …
//     left: [{ what: 'secret npm', why: 'not yours to give' }] } }
```

```ts
// features/forks
const fork = async (request: ForkRequest, call: Call) => {
  const made = await forkImp(request);

  return isRefused(made)
    ? made
    : call.answer(made, async ({ id }) => ({
        ...(await call.showImp(id)), // the whole view, as for a create
        left: made.left.map((each) => ({ ...each })),
      }));
};

const forkImp = async (request: ForkRequest): Promise<Fork | Refused> => {
  const clash = await findRefusal(request); // memory of a checkpoint, a setting, a taken name

  if (clash !== null) {
    return clash;
  }

  const hold = { holder: holds.buildHolder(request.callID) };

  try {
    const source = await (request.checkpoint === null
      ? captureSource(request, hold)
      : readCheckpoint(request, request.checkpoint));

    return isRefused(source) ? source : await createFork(request, source);
  } finally {
    await deps.transact(async (trx) => {
      await deps.files.dropFiles(trx, hold); // the fork has its own holds by now

      return null;
    });
  }
};

// in the source's turn: what it is, and then its files
const captureSource = (request: ForkRequest, hold: Hold): Promise<Source | Refused> => {
  const by = deps.access.checkImp(request.caller, { scope: 'manage', isCopied: true });

  return deps.imps.withImp({ id: request.source, by, signal: request.signal }, async (held) => {
    if (request.hasMemory && held.imp.state !== 'running') {
      return buildRefused(
        'INVALID_STATE',
        'a fork with memory needs a running imp: start it first, or fork its disk',
      );
    }

    const copy = await exportSource(request.source, 'impd');

    if (isRefused(copy)) {
      return copy;
    }

    // refused before the pause when another imp couldn't wake with this memory
    const hasMemory = request.hasMemory && 'for-another-imp';
    const saved = await held.capture({ kind: 'template', hold, disk: 'synced', hasMemory });

    return isRefused(saved) ? saved : { copy, files: saved.files.id };
  });
};

// no turn, and no wait: the files are there, and createImp refuses when they have gone since
const readCheckpoint = async (request: ForkRequest, ref: string): Promise<Source | Refused> => {
  const by = deps.access.checkImp(request.caller, { scope: 'manage', isCopied: true });
  const copy = await exportSource(request.source, by); // the caller's rights first

  if (isRefused(copy)) {
    return copy;
  }

  const files = await deps.findCheckpoint(request.source, ref);

  return files === null
    ? buildRefused('NOT_FOUND', `no checkpoint ${ref} of this imp: list its checkpoints`)
    : { copy, files: files.id };
};

const exportSource = (id: ImpID, by: Check | 'impd') =>
  deps.transact(async (trx) => {
    const imp = await deps.imps.writeImp(trx, { id, by }, {});

    return isRefused(imp) ? imp : deps.imps.exportImp(trx, imp, 'twin');
  });
```

The fork and its grants then land in one commit:

```ts
const createFork = async (request: ForkRequest, source: Source): Promise<Fork | Refused> => {
  const { project, labels } = source.copy.definition;
  const { caller } = request;
  const { principal } = caller;
  const grantsLeft: Left[] = [];

  const made = await deps.imps.createImp({
    from: {
      copy: source.copy,
      given: { project, labels, ...request.given, owner: principal.canOwn ? principal.id : null },
    },
    by: deps.access.checkCreate(caller),
    files: source.files,
    start: request.hasMemory ? 'sleeping' : 'running',
    startedBy: principal.id,
    also: async (trx, fork) => {
      const now = await deps.imps.readImp(request.source, trx);
      const refusal = await refuseChangedSource(trx, now, source.copy, caller);

      if (refusal !== null) {
        return refusal; // so there is no fork
      }

      const mayGrant = await deps.access.readGrantable(trx, caller);
      grantsLeft.push(...(await deps.copyGrants(trx, request.source, fork, mayGrant)));

      return null;
    },
  });

  return isRefused(made) ? made : { ...made, left: [...made.left, ...grantsLeft] };
};
```

```ts
export interface ForkRequest {
  readonly callID: string; // new for each call
  readonly caller: Caller;
  readonly signal: Stop; // ends the wait for the source's turn, and nothing after it
  readonly source: ImpID;
  readonly checkpoint: string | null; // an ID or a label
  readonly hasMemory: boolean;
  readonly given: {
    readonly name: string;
    readonly project?: string | null; // the source's when absent, none when null
    readonly labels?: Readonly<Record<string, string>>;
  };
}

interface Source {
  readonly copy: ImpCopy<'twin'>;
  readonly files: FilesID;
}

// "left" is what the fork doesn't have, such as a grant
export type Fork = Pick<CreatedImp, 'id' | 'operationID' | 'left' | 'ended'>;

export interface ForkDeps {
  readonly imps: Pick<
    Imps,
    'readImp' | 'findNameClash' | 'withImp' | 'writeImp' | 'exportImp' | 'createImp'
  >;
  readonly files: Pick<Files, 'listFiles' | 'dropFiles'>;
  readonly transact: Core['transact'];
  readonly openHolds: Core['openHolds'];
  readonly access: Pick<Access, 'checkImp' | 'checkCreate' | 'readGrantable'>;
  readonly copyGrants: Grants['copyGrants'];
  readonly findCheckpoint: (id: ImpID, ref: string) => Promise<SavedFiles | null>; // from checkpoints
  readonly newID: () => string; // for callID
  readonly settings: { readonly hasMemoryForks: boolean }; // IMP_MEMORY_FORKS
}
```

The feature has no table, hook, loop or part. It gives one flag, `memoryForks`, which is true when
the host has them on.

`imps.fork` is its one procedure. It needs `manage` on the source, with `isCopied`. It answers
`Changed` after the copy, since its operation is that of the new imp. So it declares
`answersWithin: { hours: 1 }`, and goes on when the caller leaves. It may not be repeated blindly: a
second call finds the name taken. A caller that didn't wait for the end reads the fork with
`imps.get`, and its grants with `grants.list`.

| Refusal                                                          | When                                                                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `BAD_REQUEST`                                                    | memory and a checkpoint are both asked for                                                                       |
| `PRECONDITION_FAILED`                                            | memory is asked for, and the setting is off or no other imp could wake with it                                   |
| `INVALID_STATE`                                                  | memory of an imp that doesn't run                                                                                |
| `CONFLICT` on the new name                                       | an imp or a service has it; carries the ID of the imp when the caller may see it                                 |
| `NAME_RESERVED`                                                  | the new name is one that impd keeps                                                                              |
| `FILES_MISSING`, `FILES_REMOVING`                                | the checkpoint's files are gone, or went after it was found                                                      |
| `CONFLICT` on the source                                         | it is gone, or has another project or other labels than its copy; nothing is left, and the caller reads it again |
| `NOT_FOUND`                                                      | no such checkpoint                                                                                               |
| `DISK_FULL`, `FREEZE_LOST`, `VM_ALIVE`, and those of host memory | as for any [capture](../core/files-and-checkpoints.md) and create                                                |

## Constraints

- The fork is the source as it was at the copy. A later change to the source, such as a stricter
  egress policy, doesn't reach the fork.
- The transaction that makes the fork decides whether the caller may still copy the source as it is
  now and create the fork, and which grants it may give. A caller with full rights gives every
  secret. Any other caller that may copy gives none.
- [Grants](../services/secrets-and-grants.md) are there before the fork's first process runs. One
  that can't come is in `left`, and never fails the fork.
- Checkpoints, leases, sessions, public exposure and network memberships stay with the source.
- A fork makes a new identity before its network opens.
- A capture of a sleeping source needs host memory for its wake, and may put idle imps to sleep.
- A source in a claim, such as a move's, is refused in its owner's words.
- A live fork, with or without memory, answers `BUSY` while an address of one of the source's
  [guest services](./guest-services.md#accepted-risks) is changing. Ask again. A fork of a
  checkpoint goes on.
- `findNameClash` comes first, so a taken name costs no copy. The create checks again.

## When something arrives in the middle

| Event                       | Before the create commits                                      | After it                                             |
| --------------------------- | -------------------------------------------------------------- | ---------------------------------------------------- |
| impd is killed              | no fork; the next start resumes the source and drops the files | the fork is finished, with its grants                |
| the caller leaves           | the fork is still made                                         | the same                                             |
| a cancel                    | there is no operation to cancel yet                            | undone, and no imp is left                           |
| the name is taken meanwhile | refused after the copy, and the files go                       |                                                      |
| the source is removed       | it waits for the capture; then `CONFLICT` on the source        | no effect: the core holds what the fork's disk needs |
| the disk is full            | `DISK_FULL` before the guest is touched                        | the core undoes the create                           |
| the boot fails              |                                                                | the fork stays in `error`, with the reason on it     |
| the same request again      | a second copy, then `CONFLICT` on the name                     | `CONFLICT` on the name, before any copy              |

At the next start, the [core](../core/start-and-stop.md) resumes a guest that a kill left paused,
and finishes or drops the capture that the kill cut. Once the imps are back, `afterImps` drops every
hold that this feature has on saved files, because no call is left that could use them.

## What stays and what changes

| Behaviour                                                    |                                                                         | Held by the test                |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- | ------------------------------- |
| A source that changed project or labels refuses the fork     | kept                                                                    | `create-forks.test.ts`          |
| The disk is copied while the source is paused for its memory | kept                                                                    | `create-paused-capture.test.ts` |
| Exec streams of the source end when its memory is copied     | kept                                                                    | `create-paused-capture.test.ts` |
| A fork reports the grants that it didn't get                 | kept, in `left`                                                         | `create-forks.test.ts`          |
| Grants are copied after the fork has booted                  | changed: in the commit that makes it                                    | `create-forks.test.ts`          |
| The answer is the whole view of the fork                     | kept, with `left` for all that stayed behind                            | `create-forks.test.ts`          |
| The call answers once the fork runs                          | changed: with its operation, and with the fork when it ends in the wait | `create-forks.test.ts`          |

## Designer's calls and assumptions

- The call has no operation to show while it copies, because the fork's operation is stored after
  the copy. Turned down: stored work around both steps. It can't keep the caller's rights, so a cut
  fork could not finish anyway.
- The copy of a source is stored as a capture of the kind `template`, with no name. A host that goes
  back to an older impd stops at a stored capture whose kind it doesn't know, so a new kind would
  hold up the source.
- Accepted risk: a kill during a fork of a sleeping imp can leave that imp awake, because the copy
  wakes it first. Nothing puts it back to sleep at the next start, for two reasons. A finished fork
  leaves its source awake too, and the source goes back to sleep when it has been idle for its usual
  time. Nothing in it is lost.
- The core undoes a pause that a kill cut, before anything else starts.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] A disk fork holds one imp at a time, with the guard against nested turns on:
      `#withImp refuses to wait for a second imp while it holds one` in
      `core/turns/create-turns.test.ts`, and
      `it holds the addresses of services while a disk fork copies its source, and frees them before the fork exists`
      in `features/forks/create-forks.test.ts`
- [x] A memory fork holds one imp at a time too, with the guard against nested turns on:
      `it takes only the expected source turn while forking with memory $memory` in
      `core/capture/create-paused-capture.test.ts`, and
      `it holds the addresses of services while a memory fork copies its source, and frees them before the fork exists`
      in `features/forks/create-forks.test.ts`
- [x] A live fork answers `BUSY` while an address of a guest service is changing, and works once it
      has settled:
      `it answers BUSY to a live $capture fork from $state while an address is unsettled ($former), and forks once it is settled`
      in `features/forks/create-forks.test.ts`
- [x] A fork of a checkpoint goes on while an address of its source is changing:
      `it forks a checkpoint while an address of its source is changing` in
      `features/forks/create-forks.test.ts`
- [x] A disk fork of a running or a stopped imp leaves its source as it was when impd is killed at
      each commit, write, copy and call to a guest, and so does a fork of a checkpoint:
      `it leaves the $source source as it was, and a whole fork with its grants or none, when impd is killed at point $point`,
      `it leaves a sleeping source asleep when impd is killed at point %d of a fork of its checkpoint`
      and
      `it keeps the finished fork when impd is killed at point $point, the last of a fork of a $source source`
      in `features/forks/create-forks.test.ts`
- [x] A memory fork leaves its source as it was when impd is killed at each point:
      `it leaves the source running, and a whole memory fork with its grants or none, when impd is killed at point %d`
      and `it keeps the finished memory fork when impd is killed at its last point` in
      `features/forks/create-forks.test.ts`, and
      `it leaves a fork that impd dies in at write $stop $moment whole or removed, with the source running`
      in `core/capture/create-memory-capture.test.ts`, and on real Firecracker
      `it lets the paused source of a memory fork run on when impd dies while the memory is written, and leaves no fork`
      in `services/daemon/e2e/enforce-memory-forks.test.ts`
- [x] A disk fork is whole and has its grants, or isn't there, when impd is killed at each of those
      points: the three tests above, and
      `it leaves a sleeping source asleep or awake, and a whole fork with its grants or none, when impd is killed at point %d`
      in `features/forks/create-forks.test.ts`
- [x] A memory fork is whole and has its grants, or isn't there, when impd is killed at each write:
      the first two tests of the line about its source
- [x] A fork gets the ports, CPU settings and egress policy of its source:
      `it gives a fork of $from the HTTP port of its source` and
      `it gives the fork an address for each service of its source that has one` in
      `features/forks/create-forks.test.ts`,
      `it boots a fork with the limit and weight of its source` in
      `core/create/resolve-cpu-settings.test.ts`, and
      `it keeps the source policy and leaves its network behind when forking %s` and
      `it writes a fork into its first table with the policy of its source` in
      `services/network-policy/egress-service.test.ts`
- [x] A disk fork isn't made when the caller loses its rights during the copy:
      `it makes no fork for a token that is removed after the copy, and leaves the image as it was`,
      `it answers $code when the caller’s token may only $scope the project $project once the source is copied`
      and `it answers $code when the source $change after the copy, and writes no imp` in
      `features/forks/create-forks.test.ts`
- [x] A memory fork isn't made when the caller loses its rights during the copy:
      `it makes no memory fork when $loss during the copy, and drops what it saved` in
      `features/forks/create-forks.test.ts`
- [x] `it forks a checkpoint while the source is busy, and the source notices nothing` in
      `features/forks/create-forks.test.ts`
- [x] "it gives a memory fork its own machine ID before its network opens", on real Firecracker: the
      test of that name in `services/daemon/e2e/enforce-memory-forks.test.ts`
- [x] A disk fork leaves no hold of its own after each case above: the tests of those cases check it
- [x] A memory fork leaves no hold of its own after each case above: the tests of those cases check
      it
