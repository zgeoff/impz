# Moves

- **Status:** draft

Read this before you build, change or review how an imp moves between hosts.

A move sends an imp from one host to another. The sender publishes the imp as a set of
[artifacts](./artifacts.md) to its own store, and the receiver fetches it over signed requests. Only
the sender records whether the imp moved, and the receiver waits for the sender's answer before it
runs or drops its copy. An imp runs on at most one host at any time, and at least one host keeps its
files until the other has committed.

To build a move, read [Contracts](#contracts) for the calls and the receiver's steps, then
[Builder decides](#builder-decides) for what this doc leaves to you.

## Shape

```mermaid
sequenceDiagram
  participant S as sender
  participant R as receiver
  S->>S: stop imp, state sending
  S->>R: open (signed)
  R-->>S: answer: a ticket
  S->>S: capture disk, publish set
  R->>S: fetch set (signed)
  R->>R: write imp as receiving
  R->>S: accept (signed)
  S->>S: record moved
  S-->>R: answer: moved (signed)
  R->>R: make imp runnable
  R->>S: done (signed)
  S->>S: drop its copy
```

## Contracts

```ts
await impz.moves.send({ name: 'shop/pr-142', to: 'cobalt' });
// → { ticketId: 'mt-0193…', phase: 'committed' }
```

```ts
// imp-ops/moves. Each host's ticket records its phase. The sender moves its copy on from the calls it
// answers: the last blob of a fetch to 'fetched', an accept to 'accepted', and a 'moved' answer to
// 'committed'.
type MovePhase = 'open' | 'fetched' | 'accepted' | 'committed';

// The sender's record, one row per ticket. Written once; it never changes after.
type SenderOutcome = {
  readonly ticketId: string;
  readonly outcome: 'moved' | 'aborted';
  readonly atMs: number;
};

// The peer calls. Each is an RFC 9421 signed request. decide() checks every call but `open`, which
// the receiver checks itself, as "Opening a move over a set" says.
type MoveCall = 'open' | 'fetch' | 'accept' | 'abort' | 'ask' | 'done';
```

### Phases

| Phase       | The receiver has                                   | Calls it may make                 |
| ----------- | -------------------------------------------------- | --------------------------------- |
| `open`      | a ticket, and a reserved slot for a warm move only | `fetch`, `abort`                  |
| `fetched`   | every artifact, and the imp as `receiving`         | `fetch`, `accept`, `abort`, `ask` |
| `accepted`  | sent its accept                                    | `ask`                             |
| `committed` | a runnable imp                                     | `ask`, `done`                     |

The `open` call comes before any ticket exists, so the table has no row for it: the receiver checks
that a trusted host signed it, and mints the ticket in answer.

On the sender, `decide()` passes only the calls in the table's row for the sender's phase of the
ticket. For a ticket whose outcome is `aborted`, it passes only `ask`. The receiver calls the sender
at `POST /move/send/accept`, `/move/send/abort`, `/move/send/ask` and `/move/send/done`, and each
answers `{ outcome, phase }`. Before it decides an `accept`, the sender counts the receiver's reads,
and takes an `open` ticket as `fetched` when those reads make a whole fetch. The sender keeps its
record in `move_send_tickets`, `move_send_outcomes` and `move_send_reads`, which
[the storage doc](../architecture/storage/moves.md#the-sources-outcome) describes.

### Opening a move over a set

The sender opens the move. The sender's start first writes and hashes the imp's checkpoint history,
as below. It then stops a running imp (a sleeping imp stays asleep and moves warm, as below), marks
it `sending`, and calls `POST /move/open` on the receiver, a signed call with no ticket that carries
the imp's name, its project, the bytes of data its disk holds, and the length of its disk. The
receiver answers a set ticket and the time by which its first read must begin, 30 minutes after the
call. The sender captures the disk as a `move-disk` artifact, publishes it as the set
`move/<ticketId>` to its `peer` repository, and records its own ticket last. The ticket is the
sender's record from then on: no undo of the start touches the imp or the set once it exists.

Between two ZFS hosts, the set carries the disk as a `zfs send` stream in place of the disk file. A
ZFS sender's `seal` step estimates the stream of the stopped disk with `zfs send -nP`, and the
`open` call offers the formats `disk` and `zfs-stream`, with a bound of the estimate plus a tenth
plus 64 MiB. A ZFS receiver picks `zfs-stream` when it is offered, and any other receiver picks
`disk`. The reply names the format, and the ticket records it with room for that format's bytes.

The sender's capture hashes one send of the move-disk's `@base`, and fails when the stream passes
the bound. Its publish carries only the part the receiver picked. Read
[the storage doc](../architecture/storage/artifacts.md#artifact-sets) for how the receiver takes the
stream.

The set carries the imp's checkpoints as one `checkpoint-history` artifact, on every pair of
backends. The sender's `mark` step writes the history before it takes the imp's lock, while the imp
keeps running, stopped or asleep as it was. It diffs each checkpoint against the one before it,
oldest first, in 16 KiB units, writes one delta per checkpoint as a layer of the history, and hashes
the history, as it hashes a sleep artifact. A delta lists each changed 16 KiB block as data, or as a
hole where the whole block is now zeros, as [Artifacts](./artifacts.md#the-oci-layout) says. Only
then does the step stop and mark the imp. When the imp's checkpoints stay as they were until the
mark, the diff never holds the imp stopped.

The imp is not yet marked while the history is written, so a checkpoint create, delete or restore
runs beside the write as it runs on any imp. An abort refuses with `CONFLICT` while the write runs,
because the start would mark and move the imp after the abort returned; abort again once the start
has marked the imp. When the write fails for any reason other than room, such as a delete or a
restore that removes a checkpoint under it, the start drops what it wrote and goes on with no
history, and the `seal` step writes one after the stop. Room counts both the disk budget and a full
or over-quota filesystem.

On ZFS the write reads each checkpoint from a read-only clone, so a delete of that checkpoint
succeeds at once, and ZFS destroys its snapshot when the write closes the clone. When a close leaves
a clone, the write closes it up to twice more, and impd destroys any clone still left when it next
starts.

Under the imp's lock, before it stops and marks the imp, the sender compares the imp's checkpoints
with those the history was written from, and refuses a list that has grown past 4096. When the lists
differ, its `seal` step removes the first history with its files, so their room is free, and writes
a new one before the `open`, with the imp held by the mark. The new history takes an artifact ID of
its own, so a late removal of the first history's files never reaches the second. A move never sends
a history whose checkpoints differ from the imp's under the mark.

The sender refuses an imp with more than 4096 checkpoints, or a history with no room, before the imp
stops. When `seal` writes the history after the stop and finds no room, the start fails, and its
undo clears the mark and leaves the imp stopped on the sender. An undo of the `mark` step removes
the history it wrote. The `open` call carries the number of checkpoints, the bytes of the history,
and the largest disk length among them, and the ticket records all three. A pin never travels: a
pinned checkpoint stays kept on the sender.

The receiver needs room for the disk's data once on either backend, because the imp's disk is a
clone of the fetched disk that shares its blocks: a reflink on XFS, a ZFS clone on ZFS. It never
asks room for a sparse disk's full length. A history needs twice its bytes: once for the fetched
deltas, and once for the checkpoints the receiver rebuilds from them. The open checks that room and
holds none. The receiver holds the room once, from its fetch through the imp's creation and the
replay of its checkpoints, so no step fails for room that the move itself holds. The fetch refuses a
set whose data would pass the room.

The receiver holds the ticket's secret, so it can present it when it fetches the set. A cold set
ticket reserves no slot, because only a warm move needs one. The receiver learns that the set is
ready by reading the sender's set index until it finds it.

A sleeping imp moves warm over a set. The sender hashes the imp's sleep artifact first, in a `seal`
step, so the receiver's first-read deadline does not run while it hashes, and the imp stays asleep
and `sending` for as long as that takes. The `open` call then carries the warm move's facts, the
length of the `vmstate` file and of the `mem` file, the data that `mem` holds, and the system
drive's SHA-256 and length. The receiver checks that its own host can load the snapshot, refuses a
host with no jailer or no guest namespaces, and reserves the sender's slot for this ticket alone. A
host whose slot is taken refuses the move, and the caller moves the imp cold. The receiver answers
whether it lacks the system drive. When it does, the sender captures the drive as a `system-drive`
artifact, and the set carries it beside the sleep artifact. The ticket records each length and the
drive's SHA-256, and `bytes` counts the `vmstate` file and the drive, so the fetch refuses a set
past them.

The sender starts the move only when it can record its ticket at least 10 minutes before the
receiver's first-read deadline. A start that fails, or is cut short by a restart, before the ticket
exists undoes every step, after the artifact and set operations of the start have ended: the imp
stops and is no longer `sending`, and no set or artifact stays held. The receiver's ticket for it
expires unread.

### Receiving a move over a set

The sender's index of the set carries the imp's header in the annotation `dev.impz.move.header`: its
name, project, ID, settings, boots, grants and the byte length of its disk. It carries each grant by
secret name with its filter, and a scoped `github-app` grant with its scope, repo pins and the
secret's binding. It carries no secret value. A header for a sleeping imp adds the warm move, the
snapshot's meta, the VM's identity and the guest's link, and no DNS answer: the receiver resolves
its own names. The header lists the checkpoints that the history carries, oldest first, each with
its label, its time and its disk length. The receiver refuses a warm header on a cold ticket, and a
cold header on a warm one. The receiver runs one durable operation per set ticket, `move-receive`,
with these steps:

1. Claim the ticket: read the sender's index until the set appears in it, then mark the ticket
   claimed, so the expiry leaves it alone. The step fails once the ticket's first-read time has
   passed.
2. Fetch the set, with the ticket's disk length as the limit on the size that the set declares.
   Before any blob opens, refuse a set whose history's layer count differs from the ticket's
   checkpoint count, whose header lists other checkpoints than the history, whose layers pass the
   ticket's history bytes, or whose largest checkpoint disk passes the ticket's.
3. Check the header against the ticket and this host: the name, the project, a free host label, no
   imp of the same ID, and a disk whose length matches the set's disk and fits the ticket's disk
   length. A host that lacks the imp's image still takes the imp, which records the image by its
   name and digest. On a refusal, send `abort` to the sender, and keep the copy until the sender
   answers `aborted`. For a warm set, also require exactly one `sleep` artifact and the
   `system-drive` artifact that the ticket asked for, and check the memory that the wake will read,
   never the header's copy: the sleep artifact's own meta, with no fork, the lengths and the drive's
   SHA-256 that the ticket approved, the drive path this host derives from that SHA-256, the slot
   the ticket keeps, the guest's link against the two that this host derives, and
   `readColdBootReason`.
4. Create the imp as `receiving` from the disk artifact, with the settings and boots from the
   header. Record the ticket on the imp's row in the insert that creates it. For a warm set, create
   the imp in the ticket's slot, install the system drive after hashing it against the approved
   SHA-256, write the guest link and the VM identity with this host's own drive path, and tag the
   fetched sleep artifact as the imp's sleep memory. Restore the header's grants onto the imp only
   when the target trusts the sender with `--grants`, and log each one the target skips, or all of
   them without it, as `grant <secret> not kept: <reason>`. Skip every lease.
5. Replay the history. On a working disk of the ticket's own, started empty, apply each delta in
   turn, checking each record, and capture a checkpoint of the imp after each one, with the label
   and time from the header and a new ID. Then release the fetched set. When a rerun finds the
   fetched set still held, it drops the checkpoints and the working disk an earlier run left, and
   starts again. When it finds the set released, it skips the replay, because an earlier run
   finished it.
6. Accept, then ask until the sender answers. Commit the imp on a `moved` answer (a warm imp lands
   `sleeping`, with its trust pending, and its first wake restores the memory with the agent socket
   of this host), and drop it on an `aborted` one.
7. After `moved`, tell the sender `done`. After either outcome, remove the ticket.

Each step after the claim acts only on the imp whose row records its ticket. Two tickets can name
one imp ID, and neither removes or commits the other's copy. A restart repeats the steps up to the
accept. On a restart, the create keeps an imp it finished, and removes and remakes one it left half
made. Just before its first accept, and only once it can dial the sender, the receiver records that
a call may have reached the sender. So the receiver can still undo the move when it no longer trusts
the sender. After a restart that finds the record, it `ask`s first, and accepts again when the ask
finds no outcome or the sender refuses the ask. The `move-receive` reconciler starts an operation
for a set ticket that has none. The receiver's startup recovery leaves set tickets, and the imps
they name, to this operation.

When no read of a set ticket begins within 30 minutes of the sender's record of it, the sender
aborts the ticket and frees the imp. That wait is the sender's own, and it ends after the receiver's
first-read deadline, which runs from the open call. `moves.send` over a set waits for the commit and
answers `{ ticketId, phase: 'committed' }`; `moves.status` adds
`set: { ticketId, phase, outcome, peer }` on the sender while a set move runs, and
`receive: { ticketId, peer }` on the receiver's staged imp. `impz move` moves every imp over a set,
and refuses a source that does not report `moveSets`. With `--stop`, it stops the imp first, so the
imp moves cold. A host with `IMP_MOVE_SETS` set to `false` refuses every move, as a sender and as a
receiver.

## Constraints

- The sender stops the imp and sets it to `sending` before it publishes. An imp in `sending` doesn't
  run.
- The receiver holds at most 8 open set tickets for one sender and 32 in all, and refuses more with
  an answer that names no imp and no byte count.
- The receiver writes the imp's row as `receiving` and doesn't run it until `committed`.
- The sender writes exactly one `SenderOutcome` per ticket. An `accept` writes `moved` unless the
  ticket already has `aborted`, and an `abort` writes `aborted` unless the ticket already has
  `moved`. Each call that the phase table passes answers with the outcome on record. A call that the
  table refuses, such as an `accept` after `aborted` or an `abort` after `moved`, gets a `403` with
  no outcome, and the receiver then learns the outcome from `ask`. Expiry comes first: an `accept`
  after the ticket's expiry gets a `410`, even on an `aborted` ticket, and the receiver learns the
  outcome from `ask`.
- The receiver never drops its copy or runs the imp on its own judgement, with one exception: a
  signed `401` that says the sender holds no such ticket, once the ticket has expired (see the last
  bullet below). After a restart in `fetched` or `accepted`, it calls `ask` until the sender
  answers. On `moved` it commits, and on `aborted` it drops its copy.
- A receiver in `fetched` that wants to give up calls `abort`, and drops its copy only when the
  answer is `aborted`.
- On `aborted`, the sender's imp leaves `sending`.
- The sender keeps its files until a `done` arrives, and after a restart answers `ask` and `done`
  from its record.
- A ticket expires 24 h after it was issued. At expiry, the sender records `aborted` for a ticket
  with no outcome yet. `decide()` still passes `ask` for an expired ticket, and `done` for an
  expired ticket that moved, so a receiver that restarts late learns the outcome.
- The sender removes its record of a ticket 7 days after the ticket expires, when the outcome is
  `aborted`, or `moved` with its `done` finished. It never removes a `moved` ticket before its
  `done` finishes.
- When the sender refuses a call with a signed `401`, it gives one of two causes: it holds no ticket
  with that ID, or the ticket's secret does not match. A receiver that gets the second keeps its
  copy and asks again. A receiver that gets the first and has not committed drops its copy, but only
  once the ticket's 24 h have passed: the sender never removes a `moved` ticket before its `done`,
  so a missing ticket past expiry was aborted.

## Decisions

- **The sender decides.** One host writes the outcome, so a lost accept, a lost answer or a restart
  on either side never leaves two runnable copies, or no host with the imp's files.
- **A move is a publish and a fetch.** The receiver fetches the set from the sender's `peer`
  repository, so a cut fetch resumes, and no long request carries a whole disk.

## Builder decides

- The retry backoff for `ask`.
- How `imp-ops/moves` is rewritten over `ArtifactSets`. The ticket table and the warm-host checks
  stay.

## Out of scope

- Moves between hosts on versions with and without sets. While the `peer` repository is on, the
  sender refuses a move to a peer that doesn't serve the set routes, with a message that names the
  peer's version.

## Chaos and explain

- Run kill rounds at each phase, on either side, and drop the last reply of each call. After each
  restart, the imp runs on at most one host, and one host still has its files.
- Run a chaos case that delays an `accept` until the receiver has restarted and asked. The sender
  records one outcome, and the host it names has a runnable imp.
- `explain` on an imp that is `sending` shows the ticket, its phase and the sender's outcome.
