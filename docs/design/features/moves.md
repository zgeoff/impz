# How an imp moves to another host

A move sends an imp's disk, its checkpoints, its settings and, when it sleeps, its memory to another
host. This page settles how two hosts that can each die at any moment end with exactly one imp. What
the two hosts say to each other, and whom a host trusts, is in [host calls](./host-calls.md).

- **The source decides.** One commit there gives the imp away, and that commit is the move.
- **Each host stores what it is about to do before the other can hear of it.** After a kill it reads
  its ticket and does the next step again.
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
- The imp keeps its ID. A running or stopped imp arrives stopped. A sleeping imp arrives asleep,
  with its processes, in any slot.
- A refusal that comes before the stop leaves a running imp running. It is `UNTRUSTED_HOST`,
  `PEER_UNREACHABLE`, `PEER_TOO_OLD` ("upgrade that host first"), `CONFLICT` for a name that is
  taken there, `DISK_FULL`, `TOO_MANY_MOVES`, `LEASED`, `COLD` with every reason, or what a part of
  the copy refuses with, such as for a public imp.
- A sleeping imp that is on a private network is refused with `ON_NETWORK`. So is one that has not
  woken since it was forked, with `NEVER_WOKEN`.
- A move that ends after the stop leaves the imp stopped at the source, as now. `why` has the code
  and the message.
- `left` names what stayed behind: leases, pins, private networks, and grants that the target didn't
  take. Each comes from the part that owns it, in the answer of the target's `createImp`. The target
  sends the list back with `done`.
- Until the [API step of the route](../route.md#17-the-other-folders-and-the-api), `moves.send`
  waits for the end of the move, as it does now.

**Events.** The source appends `MoveStarted` and `MoveAborted` while the imp is shown. A client then
sees the hand-over as the imp's removal at the source, and as a new imp at the target. No other
phase is an event: `moves.status` with a wait gives it.

## What it needs

```ts
// features/moves
export interface MoveNeeds {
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
    | 'streams'
    | 'readDiskUse'
  >;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly openClaims: Core['openClaims'];
  readonly openHolds: Core['openHolds'];
  readonly events: Pick<Core['events'], 'append'>;
  // for an offer from an older host, whose move is stored work
  readonly operations: Pick<Core['operations'], 'start' | 'list'>;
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
listener, the flag `moveSets` (`takesMoves`, from `IMP_MOVE_SETS`), and `readHostInfo` with this
host's issuer and the thumbprint of its key. `listWarnings` gives `MOVE_WAITS`, and `impFields`
gives `move` from the open ticket of the imp. Its folder of the API contract has the codes above and
those of its claims: `MOVING`, `MOVED` and `ARRIVING`. It has no part and no hook.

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
time, up to a minute. So a move needs no operation of its own. The kinds `move-start` and
`move-receive` in the [table of older work](../core/life.md) stay registered with their steps, and
end by those until step 18 of the route. Nothing starts a `move-start`, and only an offer from an
older host starts a `move-receive`.

### Stored work of older releases

These kinds aren't started again, except for the `artifact-fetch` of a `move-receive`. A kill does
the same to all four: a step that was cut runs again, and what it wrote is found by the operation's
ID.

| Kind               | Steps                                                     | When it fails                                                                          |
| ------------------ | --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `move-start`       | mark, seal, open, capture, publish, record                | before the hand-over the mark goes, and the imp is free; after it, the work goes on    |
| `artifact-publish` | hold, seal, upload, index, release                        | the holds go, and nothing is offered                                                   |
| `move-receive`     | claim, fetch, check, create, replay, accept, settle, done | before the first accept the imp and its files go; after it, the target asks until told |
| `artifact-fetch`   | stage, commit, release                                    | the stage and its holds go; a commit leaves all of the files or none                   |

## The source

First, with no turn, it asks the target to [`check`](./host-calls.md#calls-between-hosts). The
answer has the target's host facts, so `readColdReasons` says here whether sleeping memory would
wake there. Then, in one turn with the caller's check, it commits all of this together:

```ts
const claimed = await transact(async (trx) => {
  const imp = await held.claim(trx, buildClaim(ticket, 'leaving'));

  if (isRefused(imp)) {
    return imp;
  }

  if (imp.state === 'sleeping' && (await needs.readNetworks(id, trx)).length > 0) {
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
- Then the imp stops with `how: 'asked'`. When a lease refuses, the source gives the claim back, and
  the imp never stopped running.
- The capture is `best-effort` and has `hasMemory` for a sleeping imp, which never wakes. The turn
  ends here.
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
  const created = await needs.imps.createImp({
    retry: { caller: 'moves', key: row.id, request: { ticket: row.id } },
    resolve: async () => {
      const copy = needs.imps.parseCopy('same', index.copy);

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
                await needs.grants.dropGrants(trx, [imp.id], null);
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

- Files that are here are found by ID and digest, so a fetch goes on with the first one missing. A
  cut fetch of one file starts that file again.
- The files of the copy cross oldest first, each as the blocks that differ from the one before, and
  keep their IDs. The disk comes last. Its [checkpoints](./checkpoints.md#how-checkpoints-travel)
  are in the copy, so this feature sends files and knows no checkpoint.
- `createFiles` gets `origin`, `wasPending`, `createdAtMs`, `digest` and `memory` as the index has
  them, and holds the files for the ticket.
- Memory needs the system drive that its guest has open. When this host lacks it, `to.systemDrive`
  says where to write it, and the target fetches it as one more file.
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
      await needs.grants.dropGrants(trx, [imp.id], null);
    }

    await needs.files.dropFiles(trx, holdOf(row.id)); // the imp and its parts hold what they need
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

| Behaviour                                                                  |                                             | Held by the test                                       |
| -------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------ |
| Two accepts at once get one outcome; the name goes before "moved" is heard | kept                                        | `create-send-tickets.test.ts`                          |
| A refused warm move leaves the imp asleep and free                         | kept                                        | `create-set-move-start.test.ts`                        |
| After an accept the target never decides alone                             | kept                                        | `create-set-move-receive.test.ts`                      |
| A sleeping imp needs the same slot at the target                           | dropped: any slot will do                   | "it moves a sleeping imp into another slot"            |
| `IMP_ARTIFACT_REGISTRY` names a registry for file sets                     | kept: the sets can use it, and no move does | the tests of the registry repository move along        |
| A checkpoint gets a new ID at the target                                   | changed: files keep theirs                  | "it moves an imp there and back"                       |
| The source stops the imp before it asks the target                         | changed: `check` comes first                | "it leaves an imp running when the target has no room" |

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
the blob layout of a file set, and how long ended tickets stay, from 7 days up.

## Build it

1. Move the code into the folder, artifact sets, the signing key and the trust list included,
   changing nothing.
2. Put the mark behind claims, and the hold of a set behind `openHolds`.
3. Use `exportImp`, `parseCopy` and `createImp` in place of the header and the staged create.
4. Add the phases, `check`, `drop`, the second export and `narrowImp`, and answer them. Send nothing
   new yet.
5. In the next release, send the new way to a host that answers `check`. Keep the older receive, its
   history and the read records until step 18.

## Done when

- [ ] "it ends with one usable imp" passes with each host killed before and after each commit and
      each call, once and twice.
- [ ] "it leaves a leased imp running and free" passes.
- [ ] "it aborts an offer that nobody read" passes.
- [ ] "it frees the imp at the source when the target gives up, with the reason" passes.
- [ ] "it leaves no grant at the target that was revoked after the export" passes, for a revoke at
      each point up to the hand-over.
- [ ] "it drops all grants when the target stops keeping them before the commit" passes.
- [ ] "it sends no done when its own commit was refused" passes.
- [ ] "it keeps no file that the arrived imp doesn't need" passes, with a checkpoint deleted after
      the move.
- [ ] "it answers the status of a hidden imp to whoever sent it, and NOT_FOUND to a stranger"
      passes.
- [ ] "it moves a sleeping imp that wakes with its processes" passes on real Firecracker, with two
      hosts.
- [ ] "it moves an imp there and back, with its checkpoints" passes on XFS and on ZFS.
