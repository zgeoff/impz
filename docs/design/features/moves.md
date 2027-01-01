# How an imp moves to another host

A move sends an imp's disk, its checkpoints, its settings and, when it sleeps, its memory to another
host. This page settles how two hosts that can each die at any moment end with exactly one imp. What
the two hosts say to each other, and whom a host trusts, is in [host calls](./host-calls.md).

- **The source decides.** One commit there gives the imp away, and that commit is the move.
- **Each host stores what it is about to do before the other can hear of it.** After a kill it reads
  its ticket to find out what remains.
- **The target drops nothing alone once it has asked for the imp.** The source removes nothing until
  the target says that the imp is there.

```mermaid
sequenceDiagram
    participant S as Source
    participant T as Target
    S->>T: check
    S->>S: claim the imp, export it, stop it, capture it
    S->>T: open the ticket
    T->>S: read the index, fetch the files
    T->>T: create the imp under a claim, store "asking"
    T->>S: accept
    S->>S: commit: the imp is gone
    S-->>T: moved, with the rights that are left
    T->>T: commit: the imp is here
    T->>S: done, with what stayed behind
    S->>S: remove its copy
```

## What a caller gets

```ts
const { ticket } = await client.moves.send({ name: 'web', to: 'attic' });
// the imp is claimed, stopped and captured; the rest goes on without the caller

await client.moves.status({ ticket, waitSeconds: 25 });
// { ticket, side: 'source', peer: 'attic', phase: 'offered', isOpen: true, why: null, left: [], changedAtMs: … }
```

| Procedure      | On     | Does                                                                                       | Who may                                                            |
| -------------- | ------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `moves.send`   | source | starts a move                                                                              | whoever manages the imp, with `isCopied` in its rule               |
| `moves.status` | either | gives the newest ticket of an imp, or the ticket named                                     | whoever may read the imp or sent it, or manages the host           |
| `moves.list`   | either | gives the open tickets that the caller may ask about                                       | the same                                                           |
| `moves.abort`  | either | gives the move up: at the source until the hand-over, at the target until its first accept | whoever manages the imp or the host, or sent it; later: `CONFLICT` |

- `to` takes the name that a host is trusted under, or its issuer, `host:<id>`. `status` and `abort`
  take `{ ticket }` or `{ id }`, the ID of the imp.
- The rule for a ticket holds while the imp is hidden, since `readImp` finds it. Once the imp is
  gone, only whoever sent it or manages the host passes it. Anybody else gets `NOT_FOUND`.
- The imp keeps its ID. A running or stopped imp arrives stopped. A sleeping imp normally arrives
  asleep, with its processes, in any slot.
- For `--stop`, the CLI sends `moves.send({ name, to, stop: true })`, and never calls `imps.stop`
  for a move. The source ends leases and discards sleeping memory so the imp arrives stopped.
  Omitting `stop` means `false`.
- A refusal that comes before the stop leaves a running imp running. It is `UNTRUSTED_HOST`,
  `PEER_UNREACHABLE`, `CONFLICT` for a name that is taken there, `DISK_FULL`, `TOO_MANY_MOVES`,
  `LEASED`, `COLD` with every reason, or what a part of the copy refuses with, such as for a public
  imp.
- A warm move of an imp on a private network is refused with `ON_NETWORK`. So is one that has not
  woken since it was forked, with `NEVER_WOKEN`.
- A move that fails after the stop leaves the imp stopped at the source, as now. `why` has the code
  and the message.
- `left` names what stayed behind: leases, pins, private networks, and grants that the target didn't
  take. Each comes from the part that owns it, in the answer of the target's `createImp`. The target
  sends the list back with `done`.

**Events.** The source appends `MoveStarted` and `MoveAborted` while the imp is shown. A client then
sees the hand-over as the imp's removal at the source, and as a new imp at the target. No other
phase is an event: `moves.status` with a wait gives it.

## What it needs

```ts
// features/moves
export interface MoveDeps {
  readonly imps: Pick<
    Imps,
    | 'readImp'
    | 'withImp'
    | 'writeImp'
    | 'exportImp'
    | 'parseCopy'
    | 'narrowImp'
    | 'createImp'
    | 'findNameClash'
    | 'readHostFacts'
    | 'readColdReasons'
  >;
  readonly files: Pick<
    Files,
    | 'listFiles'
    | 'holdFiles'
    | 'dropFiles'
    | 'createFiles'
    | 'openFiles'
    | 'sealFiles'
    | 'readDiskUse'
  >;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly openClaims: Core['openClaims'];
  readonly openHolds: Core['openHolds'];
  readonly events: Pick<Core['events'], 'append'>;
  readonly stopping: Stop;
  readonly nowMs: () => number;
  readonly log: Log;

  // from the services
  readonly access: Pick<Access, 'checkImp' | 'checkHost'>;
  readonly grants: Pick<SecretsAndGrants, 'dropGrants' | 'applyGrants'>;
  readonly readNetworks: NetworkPolicy['readNetworks'];

  // this host's ID, and the key that signs its calls
  readonly host: HostIdentity;
  readonly signer: HostSigner;

  // where peers call this host: IMP_PEER_URL, or its tailnet address; a call signed for another is refused
  readonly readPeerUrl: () => Promise<string | Refused>;

  // from tailnet names, through the feature list
  readonly beforeHandover: (id: ImpID) => Promise<void>;

  // adapters: a signed call, a signed read of the source's index, and a signed read of a file that
  // starts at a byte; the index is checked before the ticket stores it
  readonly callPeer: CallPeer;
  readonly readIndex: (
    peer: TrustedHost,
    ticket: string,
    signal: Stop,
  ) => Promise<MoveIndex | Refused>;
  readonly readPeer: (
    peer: TrustedHost,
    file: { readonly ticket: string; readonly digest: string; readonly fromByte: number },
    signal: Stop,
  ) => Promise<ReadableStream<Uint8Array> | Refused>;
  readonly settings: { readonly takesMoves: boolean };
}
```

It also declares `procedures` for `moves.*` and `hosts.*`, a `Route` for `/move/*` on the `api`
listener and `readHostInfo` with this host's issuer and the thumbprint of its key. The setting
`IMP_MOVE_SETS` gives `takesMoves`. While it is off, `moves.send`, `check` and `open` are refused,
and the moves under way end. `listWarnings` gives `MOVE_WAITS`, and `impFields` gives `move` from
the open ticket of the imp. The moves folder owns the contract, including the codes above and the
claim codes `MOVING`, `MOVED` and `ARRIVING`. The generator writes the client-facing declarations in
`libs/api`. Moves has no part and no hook.

| Table             | Holds                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `send_tickets`    | one row for each imp sent: imp, peer, who sent it, phase, index, rights, `why`, `left`, when it was last read |
| `receive_tickets` | one row for each imp that comes: imp, peer, phase, what `open` said, `why`, `left`                            |
| `peer_nonces`     | the used numbers of signed calls                                                                              |
| `trusted_issuers` | the [hosts that this one trusts](./host-calls.md#trust)                                                       |

All four are `own`, and the tickets are `'outlives'`, since a ticket stays when its imp goes. The
ticket's ID is the key of the claim, of the hold on the files and of the create.

```ts
type SendPhase = 'preparing' | 'offered' | 'moved' | 'removing' | 'removed' | 'aborted';
type ReceivePhase = 'fetching' | 'asking' | 'here' | 'done' | 'dropping' | 'dropped';
```

One loop runs every 5 s, and at once after a call. It takes each ticket one step on from its phase,
and never works on one ticket twice at a time. After a failure it waits 1 s, then twice as long each
time, up to a minute. So a move needs no operation of its own.

impd has one form of a move, and no code for an older one. An upgrade
[refuses while a move is open](../route.md#work-that-is-still-open), and the ID of each hand-over
stays on record for a [rollback](./host-upkeep.md#moving-a-host-to-another-release).

## The source

First, with no turn, it asks the target to [`check`](./host-calls.md#calls-between-hosts). The
target must pass even for `stop: true`. A target that has no such call is `PEER_UNREACHABLE`. On any
refusal, leave the imp, its memory and leases untouched. In one turn on the same imp ID, check the
caller. Set `sendMemory` only for a sleeping imp without `stop: true`. Only a warm move needs
`readColdReasons` with the target's host facts, a previous wake and a check for private networks.
Commit the claim, export and holds together:

```ts
const claimed = await transact(async (trx) => {
  const imp = await held.claim(trx, buildClaim(ticket, 'leaving'));

  if (isRefused(imp)) {
    return imp;
  }

  if (sendMemory && (await deps.readNetworks(id, trx)).length > 0) {
    return buildRefused(
      'ON_NETWORK',
      'web sleeps on a private network: stop it, or leave the network',
    );
  }

  const copy = await imps.exportImp(trx, imp, 'same');

  if (isRefused(copy)) {
    return copy; // such as an imp that is public
  }

  const missing = await holdAll(trx, copy.files, ticket); // so a removed checkpoint stays until the end

  if (isRefused(missing)) {
    return missing;
  }

  await putSent(trx, { id: ticket, impID: id, peer: issuer, phase: 'preparing' });

  return copy;
});
```

- The claim comes first, so no checkpoint, policy or grant is added after the export. A grant may
  still be taken away.
- For `stop: true`, the source now stops the claimed imp with `how: 'forced'`. Otherwise it stops a
  running imp with `how: 'asked'`. If a lease refuses, release the claim and leave the imp running.
- Capture with `best-effort` and `hasMemory: sendMemory`. A sleeping imp never wakes. End the turn.
- The source seals the files, and stores the phase `offered` with the index. That commit reads the
  phase first. When an abort came in between, it drops the ticket's hold and offers nothing.
- Only then does it call `open`. A refusal aborts the ticket, with the refusal as `why`.

The hand-over is one commit, asked for as often as the target likes. Its code is in the hard case of
[holding an imp](../core/holding-an-imp.md#hard-case-an-accept-that-is-asked-twice), where `outcome`
stands for the phases `moved` and `aborted`. It exports the imp again, and stores that copy as
`rights` with the phase `moved`.

- After the commit and before each answer, the source calls `beforeHandover`, so the imp's tailnet
  name is free when the target takes it. A failure there is logged, and the answer still goes.
- On `done` the phase becomes `removing`. The loop removes the imp with `held.remove()`, lets the
  files go and stores `removed`.
- An offer that nobody reads for 30 minutes, or that is 24 hours old, is aborted. A ticket in
  `moved` has no limit.
- An abort ends the claim, drops the hold and stores `aborted` in one commit.

## The target

`open` runs the checks of `check` again, and the number of tickets in `fetching`: 8 for each host
and 32 in all. Its commit is the ticket. The loop does the rest, and starts from the top each time:

```ts
const receive = async (row: ReceiveTicket, index: MoveIndex, disk: FilesID, signal: Stop) => {
  const created = await deps.imps.createImp({
    retry: { caller: 'moves', key: row.id, request: { ticket: row.id } },
    resolve: async () => {
      const copy = deps.imps.parseCopy('same', index.copy);

      return isRefused(copy)
        ? copy
        : {
            from: { copy },
            by: 'impd',
            id: row.impID,
            claim: buildClaim(row.id, 'arriving'), // hidden, and "keep"
            files: disk,
            start: index.start,
            also: async (trx, imp) => {
              if (!(await isGrantsKept(row.peer, trx))) {
                await deps.grants.dropGrants(trx, [imp.id], null);
              }

              return null;
            },
          };
    },
  });

  if (isRefused(created)) {
    return created; // the phase becomes "dropping"
  }

  const ended = await waitFor(created.ended, signal);

  return isRefused(ended) ? ended : created.left; // stored with "asking", before the first accept
};
```

- Files that are here are found by ID and digest, so a fetch goes on with the first one missing.
  After a dropped connection, a read goes on at the byte that it reached. The file starts again
  after a restart of impd, or once the source has sent nothing for some minutes.
- The files of the copy cross oldest first, each as the blocks that differ from the one before, and
  keep their IDs. The disk comes last. Its [checkpoints](./checkpoints.md#how-checkpoints-travel)
  are in the copy, so this feature sends files and knows no checkpoint.
- `createFiles` gets `origin`, `wasPending`, `createdAtMs` and `digest` as the index has them, and
  holds the files for the ticket. The memory of a sleeping imp comes after the disk, under the same
  hold.
- Memory needs the system drive that its guest has open. When this host lacks it, the target fetches
  it as one more file.
- A dropped connection doesn't count as a failure, and the next pass goes on. A refusal, such as
  `DISK_FULL`, turns the phase to `dropping`, with the refusal as `why`. So does a ticket that is
  still in `fetching` after 24 hours and 10 minutes, when the source has given up too.
- In `dropping` the loop removes the imp if it is there, lets the files go, and calls `drop` until
  the source has heard it or 24 hours have passed. Then it stores `dropped`. After an `aborted`
  answer it calls nobody.

The target ends its claim in the same commit that takes away the rights lost on the way:

```ts
const activate = (row: ReceiveTicket, answer: Json) =>
  transact(async (trx) => {
    const rights = imps.parseCopy('same', answer);

    if (isRefused(rights)) {
      return rights; // the imp stays claimed, and the loop asks again
    }

    const imp = await imps.writeImp(trx, asOwner(row.impID, row.id), { claim: null });

    if (isRefused(imp)) {
      return imp; // the copy isn't here, so the source must keep its own
    }

    await imps.narrowImp(trx, imp, rights);

    if (!(await isGrantsKept(row.peer, trx))) {
      await deps.grants.dropGrants(trx, [imp.id], null);
    }

    await deps.files.dropFiles(trx, holdOf(row.id)); // the imp and its parts hold what they need
    await putReceived(trx, { ...row, phase: 'here' });

    return null;
  });
```

- After the commit it calls `applyGrants`. Then `done` goes out, and only from the phase `here`. A
  refused commit never sends it.
- A host that keeps no grants from the source drops them twice: in the create's `also`, and here,
  because the owner may change that in between.
- A ticket in `here` is no longer open to a client: the imp is in use. The loop says `done` until
  the source has heard it, at most once a minute.
- An `aborted` answer turns `asking` to `dropping`. Every other refusal, and silence, means "ask
  again".

## Each point where a host can die

| Killed                                | On record                | After the restart                                             |
| ------------------------------------- | ------------------------ | ------------------------------------------------------------- |
| source, before the claim's commit     | nothing                  | the imp is as it was                                          |
| source, from there up to `offered`    | `preparing`              | `recover` aborts; the imp still runs if the stop hadn't begun |
| source, around `open`                 | `offered`                | calls `open` again; the target answers the same               |
| target, before its ticket             | nothing                  | the source calls again                                        |
| target, up to the end of the create   | `fetching`               | goes on; finished files and the create are found              |
| target, around `accept`               | `asking`                 | accepts again                                                 |
| source, before the hand-over's commit | `offered`                | the target asks again                                         |
| source, after it, before the answer   | `moved`, with the rights | answers from the ticket                                       |
| target, before it ends the claim      | `asking`                 | accepts again, and gets the same answer                       |
| target, after it                      | `here`                   | says `done` again                                             |
| target, while it gives up             | `dropping`               | removes what is there, and says `drop` again                  |
| source, around the removal            | `moved` or `removing`    | is told again, or removes the imp again                       |

The same table applies when the SQLite worker exits and impd loses the result of a commit. The
supervisor restarts impd. If the source lost the reply to the hand-over commit, `offered` lets it
try again and `moved` makes it return the stored rights. The target stays in `asking` until it gets
an answer. If it lost the reply to its own commit, `here` lets it send `done`.

At a restart, `recover` works from the ticket alone and calls no host. It aborts a move in
`preparing`, and keeps every other claim for the loop. It never removes a handed-over imp by itself:
if the target had lost its copy, that would be the last one. `afterImps` drops the hold of each
ticket that has ended.

**What else can arrive in the middle:**

| Event                               | Source                                                    | Target                                          |
| ----------------------------------- | --------------------------------------------------------- | ----------------------------------------------- |
| somebody uses, stops or removes it  | `MOVING` with `retryAfterS: 30`; after the commit `MOVED` | `ARRIVING`                                      |
| an abort and an accept at once      | one commits first; an abort that is late gets `CONFLICT`  | asks, and hears which                           |
| a grant is revoked                  | the row goes; the hand-over exports what is left          | drops it in the commit that ends its claim      |
| trust in the other host ends        | its open reads end, and the ticket runs out               | `fetching` is dropped; `asking` waits for trust |
| the disk fills up                   | the capture is refused, and the claim given back          | `dropping`                                      |
| impd shuts down                     | puts the imp to sleep if it still has a VM                | the fetch ends, and goes on later               |
| moves are switched off by a setting | refuses new ones, finishes those under way                | the same                                        |

## A wait that doesn't end

A target in `asking` can't know whether the imp was given away. A source in `moved` can't know
whether it arrived. Each waits until the other host answers, however long that is. After 10 minutes
`MOVE_WAITS` is among the host's [warnings](./host-upkeep.md#health-and-warnings). It says how many
moves wait, names no imp and no host, and points at `moves.list`. That call gives each ticket, its
imp, the other host and the time to a caller who may ask about it. Bring that host back, or trust it
again.

## Behaviour kept and changed

| Behaviour                                              |                                                                                                                             | Held by the test                                                                               |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Two accepts at once get one outcome                    | kept                                                                                                                        | "it gives two accepts at once the same answer, and removes the imp once"                       |
| The tailnet name goes before "moved" is heard          | kept                                                                                                                        | "it takes the name of an imp away before the host that takes the imp hears that it may"        |
| A refused warm move leaves the imp asleep and free     | kept                                                                                                                        | "it refuses a sleeping imp that the target cannot wake, with the reason, and leaves it asleep" |
| After an accept the target never decides alone         | kept                                                                                                                        | the sweeps of `create-sender.test.ts` and `create-receiver.test.ts`                            |
| A sleeping imp needs the same slot at the target       | dropped: any slot will do                                                                                                   | "it moves a sleeping imp into another slot, and wakes it there on its memory"                  |
| `IMP_ARTIFACT_REGISTRY` names a registry for file sets | dropped with the sets: a move sends its files under its ticket, nothing else made a set, and no move ever used the registry | none                                                                                           |
| A checkpoint gets a new ID at the target               | changed: files keep theirs                                                                                                  | "it moves an imp there and back, with its checkpoints"                                         |
| The source stops the imp before it asks the target     | changed: `check` comes first                                                                                                | "it refuses a move with --stop while the target has no room, and leaves the imp running"       |

## Accepted risks

- When one host is gone for good, the other waits for ever. The operator sees `MOVE_WAITS`, and the
  copy that is left stays on its disk.
- After `moved`, a target that lost its database leaves the only copy at the source, hidden and
  claimed. The status says so, and nothing removes it.

## Designer's calls

- The hand-over exports the whole imp again. A list of what was revoked would need every part to
  keep one.
- `moves.send` answers with a ticket and no operation, because the work belongs to two hosts and
  outlives the imp on one of them.

## Builder decides

The other columns of the tickets, how many tickets the loop takes at once, how progress is counted,
the blob layout of a file set and how long to keep ended tickets beyond the
[rollback window](./host-upkeep.md#moving-a-host-to-another-release).

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/` and `apps/`.

- [x] While `IMP_MOVE_SETS` is off, a host neither sends nor takes an imp, and a move that is under
      way ends:
      `it refuses a move with --stop while this host has moves off, and leaves the imp running` and
      the same while the target has moves off, in `features/moves/create-move-calls.test.ts`,
      `it refuses a check when it takes no moves` in `impd/build-arrival-host.test.ts`, and
      `it ends a move under way after both hosts turn their settings off` in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] A target that is killed once, before and after the commit of each step of its receive and of
      its create, ends the move with one usable imp:
      `it ends with one usable imp when the target is killed at any one point, part %d of 30` in
      `features/moves/tickets/create-receiver.test.ts`
- [x] "it ends with one usable imp" passes with each host killed before and after each commit and
      each call, once and twice:
      `it ends with one usable imp when the source is killed at any one point, part %d of 48` and
      `it ends with one usable imp when the source is killed at any point and again after it starts, part %d of 72`
      in `features/moves/tickets/create-sender.test.ts`, and
      `it ends with one usable imp when the target is killed at any one point, part %d of 30` and
      `it ends with one usable imp when the target is killed at any point and again after it starts, part %d of 42`
      in `features/moves/tickets/create-receiver.test.ts`
- [x] Losing the SQLite worker before and after each hand-over and activation commit leaves one
      usable imp, even when the worker exits before it reports a successful commit:
      `it exits before a caller hears of a commit when the worker dies just $moment it` in
      `impd/open-host-database.test.ts`, and
      `it ends with one usable imp when the $victim loses its database worker just $moment the $commit commit`
      in `features/moves/tickets/create-move-tickets.test.ts`
- [x] With and without `--stop`, a full target leaves the source unclaimed, with its leases and
      sleeping memory or running VM intact:
      `it keeps the lease of an imp when the target of its move has no room, with stop %p` in
      `features/leases/create-leases.test.ts`, and
      `it leaves a sleeping imp its memory when the target has no room, with stop %p` in
      `features/moves/create-move-calls.test.ts`
- [x] `--stop` moves a sleeping imp cold: `it moves a sleeping imp cold with --stop` in
      `features/moves/create-move-calls.test.ts`
- [x] "it leaves a leased imp running and free" passes, in `features/leases/create-leases.test.ts`
- [x] A send answers with its ticket before the target has the imp:
      `it answers a send with its ticket before the target has the imp` in
      `features/moves/create-move-calls.test.ts`
- [x] `impz move` follows the ticket to its end, and a move whose CLI is killed ends all the same:
      `it follows a move to its end, and names the leases and the networks that it left behind, in $form`
      and `it ends a move whose impz is killed before the target has the imp` in
      `apps/cli/src/commands/move-command.test.ts`
- [x] An offer that nobody read is aborted:
      `it gives an offer up that nobody reads for 30 minutes, and frees the imp` in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] "it frees the imp at the source when the target gives up, with the reason" passes, in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] "it leaves no grant at the target that was revoked after the export" passes, for a revoke at
      each point up to the hand-over, in `impd/build-arrival-host.test.ts`, and
      `it leaves no grant on either host that was taken back as the source calls /move/open`, the
      same for each call and each read up to the hand-over, in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] All grants are dropped when the target stops keeping them before the commit:
      `it brings no grant once the target stops keeping them before the hand-over, and says so` in
      `features/moves/tickets/create-move-tickets.test.ts`
- [x] "it sends no done when its own commit was refused" passes:
      `it sends no done when its own commit was refused, and keeps the imp hidden` in
      `impd/build-arrival-host.test.ts`
- [x] "it keeps no file that the arrived imp doesn't need" passes, with a checkpoint deleted after
      the move, for a stopped imp and a sleeping one:
      `it keeps no file that the arrived imp doesn't need, once the checkpoint that it had before its $action is deleted`
      in `features/moves/tickets/create-move-tickets.test.ts`
- [x] "it answers the status of a hidden imp to whoever sent it, and NOT_FOUND to a stranger"
      passes, in `features/moves/create-move-calls.test.ts`
- [x] On real Firecracker, with two hosts, a sleeping imp moves and wakes with its processes:
      `it moves a sleeping imp over a set with its memory, and a process that was counting keeps counting on the target`
      in `services/daemon/e2e/journey-moves-sets.zfs.test.ts`
- [x] "it moves an imp there and back, with its checkpoints" passes on XFS and on ZFS:
      `it moves an imp there and back, with its checkpoints, between hosts on %s` in
      `features/moves/tickets/create-move-tickets.test.ts`
