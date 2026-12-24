# How an imp moves to another host

A move sends an imp's disk, its checkpoints, its settings and, when it sleeps, its memory to another
host. This page settles how two hosts that can each die at any moment end with one imp, and never
with two or none. It is a sketch to test the core, and is finished before anyone builds from it.

- **The source decides.** One commit there gives the imp away, and that commit is the move.
- **Each host stores what it is about to do before the other can hear of it.** After a kill it reads
  its ticket and does the next step again.
- **The target drops nothing alone once it has asked for the imp.** The source removes nothing until
  the target says that the imp is there.

```mermaid
sequenceDiagram
    participant S as Source
    participant T as Target
    S->>T: check: name, project
    S->>S: claim the imp, export it, stop it, capture it
    S->>T: open the ticket
    T->>S: read the index, fetch the files
    T->>T: create the imp under a claim, store "asking"
    T->>S: accept
    S->>S: commit: the imp is gone
    S-->>T: moved, with the rights that are left
    T->>T: commit: the imp is here
    T->>S: done
    S->>S: remove its copy
```

## What a caller gets

```ts
const { ticket } = await client.moves.send({ name: 'web', to: 'attic' });
// the imp is claimed, stopped and captured; the rest goes on without the caller

await client.moves.status({ ticket, waitSeconds: 25 });
// { ticket, side: 'source', peer: 'attic', phase: 'offered', isOpen: true, why: null, left: [], waitingSinceMs: … }
```

| Procedure      | On     | Does                                                                                       |
| -------------- | ------ | ------------------------------------------------------------------------------------------ |
| `moves.send`   | source | starts a move; the caller must manage the imp                                              |
| `moves.status` | either | gives the newest ticket of an imp, or the ticket named; `why` says what stopped it         |
| `moves.abort`  | either | gives the move up: at the source until the hand-over, at the target until its first accept |
| `moves.settle` | either | ends a wait for a host that is gone for good; see [below](#a-host-that-never-comes-back)   |

- The imp keeps its ID. A running or stopped imp arrives stopped. A sleeping imp arrives asleep,
  with its processes.
- A refusal that comes before the stop leaves a running imp running: `UNTRUSTED_HOST`, a taken name,
  no room, `COLD` with every reason, a public imp, or `LEASED`.
- A move that ends after the stop leaves the imp stopped at the source, as now.
- `left` names what stayed behind: leases, pins, private networks, and grants that the target didn't
  take. Each comes from the part that owns it, in the answer of the target's `createImp`.
- `moves.status` also takes an imp's ID, for an imp that was handed over, and for as long as its
  ticket is kept. Each change of a phase is an event of the imp, so nobody has to ask in a loop.

## What it stores

The two ticket tables are `own` and `'outlives'`, since a ticket stays when its imp goes. The
ticket's ID is the key of the claim, of the hold on the files and of the create.

| Table             | Phases                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `send_tickets`    | `preparing`, `offered`, `moved`, `removing`, then `removed` or `aborted`                      |
| `receive_tickets` | `fetching`, `asking`, `here`, then `done`; or from the first two `dropping`, then `dropped`   |
| `peer_nonces`     | the used numbers of [signed calls](../services/host-identity.md#signed-calls-belong-to-moves) |

One loop runs every 5 s, and at once after a call. It takes each ticket one step on from its phase,
and never works on one ticket twice at a time. So a move needs no operation of its own.

## The source

In one turn, with the caller's check, the source reads whether sleeping memory would wake at the
target, and then commits all of this together:

```ts
const claimed = await transact(async (trx) => {
  const imp = await held.claim(trx, buildClaim(ticket, 'leaving'));

  if (isRefused(imp)) {
    return imp;
  }

  const copy = await imps.exportImp(trx, imp, 'move');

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
  the imp has run all along.
- The capture is `best-effort` and has `hasMemory` for a sleeping imp, which never wakes.
- The turn ends here. The source seals the files, stores the phase `offered` with the index, and
  only then calls `open`. An abort that came in between wins, and the files are let go.
- A sleeping imp on a private network is refused, and so is a fork that has not woken yet, as now.

The hand-over is one commit, asked for as often as the target likes. Its code is the hard case of
[holding an imp](../core/holding-an-imp.md#hard-case-an-accept-that-is-asked-twice). Before it
stores the outcome, it exports the imp again:

```ts
const rights = await imps.exportImp(trx, moved, 'move'); // what is left of them now

if (isRefused(rights)) {
  return rights; // rolls back, so the ticket still says "offered"
}

await putSent(trx, { ...sent, phase: 'moved', rights: rights.toJson() });
```

- After the commit and before the answer, the source calls `beforeHandover`, so the imp's tailnet
  name is free when the target takes it. A failure there is logged, and the answer still goes.
- On `done` the phase becomes `removing`. The loop removes the imp with `held.remove()`, lets the
  files go and stores `removed`.
- An offer that nobody reads for 30 minutes, or that is 24 hours old, is aborted. A ticket in
  `moved` has no limit.

## The target

`open` checks trust, the name, the host names, the room and the number of open tickets: 8 for each
host and 32 in all. Its commit is the ticket in the phase `fetching`. The loop does the rest, and
starts from the top each time: `createFiles` for each set of files, then `createImp` with the ticket
as its retry key. The imp comes claimed. Its [checkpoints](./checkpoints.md#how-checkpoints-travel)
are a part of its copy, so this feature sends files and knows no checkpoint.

- Files that are here are found by ID and digest, so a fetch goes on with the first one missing.
- The files of the copy cross oldest first, each as the blocks that differ from the one before, and
  keep their IDs. The disk comes last. Two hosts with the same `Files.streams.form` send the disk
  that way.
- The retry key makes a second pass find the first create. When the create has ended well, the phase
  becomes `asking`, and only then does the first `accept` go out.
- A dropped connection is no failure, and the next pass goes on. A refusal, such as `DISK_FULL`,
  turns the phase to `dropping`: remove the imp if it is there, let the files go, store `dropped`
  with the reason.
- Memory needs the system drive that its guest has open. When this host lacks it, `to.systemDrive`
  says where to write it, and the source sends it with the memory.

The target ends its claim in the commit that takes the rights which went on the way:

```ts
const activate = (row: ReceiveTicket, answer: Json) =>
  transact(async (trx) => {
    const rights = imps.parseCopy('move', answer);

    if (isRefused(rights)) {
      return rights; // the imp stays claimed, and the loop asks again
    }

    const imp = await imps.writeImp(trx, asOwner(row.impID, row.id), { claim: null });

    if (isRefused(imp)) {
      return imp; // the copy isn't here, so the source must keep its own
    }

    await imps.narrowImp(trx, imp, rights);

    if (!(await isGrantsKept(row.peer, trx))) {
      await grants.dropGrants(trx, [imp.id], null);
    }

    await putReceived(trx, { ...row, phase: 'here' });

    return null;
  });
```

- `done` goes out only from the phase `here`. A refused commit never sends it.
- A host that keeps no grants from the source drops them twice: in the create's `also`, and here,
  because the owner may change that in between.
- An `aborted` answer turns `asking` to `dropping`. Every other refusal, and silence, means "ask
  again".

## Each point where a host can die

| Killed                                | On record                | After the restart                                             |
| ------------------------------------- | ------------------------ | ------------------------------------------------------------- |
| source, before the claim's commit     | nothing                  | the imp is as it was                                          |
| source, from there up to `offered`    | `preparing`              | `recover` aborts; the imp still runs if the stop hadn't begun |
| source, around `open`                 | `offered`                | the target fetches, or the ticket runs out                    |
| target, before its ticket             | nothing                  | the source calls again, then aborts                           |
| target, up to the end of the create   | `fetching`               | goes on; finished files and the create are found              |
| target, around `accept`               | `asking`                 | accepts again                                                 |
| source, before the hand-over's commit | `offered`                | the target asks again                                         |
| source, after it, before the answer   | `moved`, with the rights | answers from the ticket                                       |
| target, before it ends the claim      | `asking`                 | accepts again, and gets the same answer                       |
| target, after it                      | `here`                   | says `done` again                                             |
| source, around the removal            | `moved` or `removing`    | is told again, or removes the imp again                       |

At a restart, `recover` works from the ticket alone and calls no host. It aborts a move in
`preparing`, and keeps every other claim for the loop. It never removes a handed-over imp by itself:
if the target had lost its copy, that would be the last one.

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

## A host that never comes back

A target in `asking` can't know whether the imp was given away. A source in `moved` can't know
whether it arrived. Both wait for ever, and `moves.status` shows for whom and since when. When the
other host is gone for good, a caller who manages the whole host decides:

```ts
await client.moves.settle({ ticket, as: 'here', peerIsGone: 'attic' });
```

- At a target, `here` makes the imp usable and drops every grant, because nobody can say which were
  revoked. `gone` drops the copy.
- At a source, `gone` removes the copy. `here` is refused: the imp was given away.
- `peerIsGone` repeats the other host's name. If that host does come back, the imp may run on both.
  No check can see that, so the answer says it.

## Calls between hosts

- Each call and each answer is signed with the [host's key](../services/host-identity.md), and trust
  is read again for each one. An answer counts only for the request that it signs.
- The nonce of a call is stored in the transaction of the write that it asks for.
- A call goes to a literal tailnet address, checked at each dial, and follows no redirect.
- The source serves a ticket's files only to the host on that ticket. `readTrustEnd` ends each read.
- The set stays an OCI index, with the move's header in an annotation.
- `check` is new. A target that doesn't know it is refused before the imp stops, with "upgrade that
  host first".
- An older host can still send an imp here. `open` takes its header as well, and that move ends by
  the older rules. The [last step of the route](../route.md#18-clear-out) ends this.
- `check` asks `findNameClash` for the imp's name and its service addresses, so a clash shows before
  anything stops.
- A missing ticket is a signed `NO_TICKET`, and the target goes on waiting. A source that lost its
  database would say the same, and then the target has the only copy.

## Where it strains

| Rule                             | What moves needs                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| a feature knows no other feature | one function in the feature list, `beforeHandover`: a name on the tailnet must be free before the other host hears "moved" |

## What stays and what changes

| Behaviour                                                                  |                                                                     | Held by the test                                        |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------- |
| Two accepts at once get one outcome; the name goes before "moved" is heard | kept                                                                | `create-send-tickets.test.ts`                           |
| A refused warm move leaves the imp asleep and free                         | kept                                                                | `create-set-move-start.test.ts`                         |
| After an accept the target never decides alone                             | kept, but for `moves.settle`                                        | `create-set-move-receive.test.ts`                       |
| A checkpoint gets a new ID at the target                                   | changed: files keep theirs                                          | "it moves an imp there and back"                        |
| The source stops the imp before it asks the target                         | changed: `check` comes first                                        | "it leaves an imp running when the target has no room"  |
| `moves.send` answers at the end of the move                                | changed: it answers with the ticket                                 | the builder writes one                                  |
| The source writes a history of checkpoints first                           | dropped: held files are sent as they are                            | the delta tests stay                                    |
| The source counts what was read before it accepts                          | dropped: the target proves each digest                              | none                                                    |
| A ticket has a secret besides the signatures                               | dropped: they prove the host that it names                          | "it refuses an accept that another trusted host signed" |
| Reading a set from a registry                                              | not brought along: nothing calls it, and the index keeps its format | none                                                    |

## Designer's calls

- The hand-over exports the whole imp again. A list of what was revoked would need every part to
  keep one.
- Accepted risk: after `moved`, a target that lost its database leaves the only copy at the source,
  removed by `gone` alone. The status says so, and the files stay until then.

## Open questions

- The owner settles whether `moves.settle` exists. "Yes" is the pick: without it, a wait for a lost
  host has no end.

## Builder decides

The columns of the tickets, how many tickets the loop takes at once, the pauses between retries, how
progress is counted, and how long ended tickets stay, from 7 days up.

## Build it

1. Move the code into the folder, artifact sets included, changing nothing.
2. Put the mark behind claims, and the hold of a set behind `openHolds`.
3. Use `exportImp`, `parseCopy` and `createImp` in place of the header and the staged create.
4. Add `check`, the second export and `narrowImp`.
5. Replace the two stored operations with phases and the loop, once no older one is open. Delete the
   history, the read records and the staged create.

## Done when

- [ ] "it ends with one usable imp" passes with each host killed before and after each commit and
      each call, once and twice.
- [ ] "it leaves a leased imp running and free" passes.
- [ ] "it aborts an offer that nobody read" passes.
- [ ] "it leaves no grant at the target that was revoked after the export" passes, for a revoke at
      each point up to the hand-over.
- [ ] "it drops all grants when the target stops keeping them before the commit" passes.
- [ ] "it sends no done when its own commit was refused" passes.
- [ ] "it moves a sleeping imp that wakes with its processes" passes on real Firecracker, with two
      hosts.
- [ ] "it moves an imp there and back, with its checkpoints" passes on XFS and on ZFS.
- [ ] "it settles a wait by hand, and refuses to take back an imp that was given away" passes.
