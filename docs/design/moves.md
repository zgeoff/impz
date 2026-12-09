# Moves

- **Status:** draft

Read this before you build, change or review how an imp moves between hosts.

A move sends an imp from one host to another. The sender publishes the imp as a set of
[artifacts](./artifacts.md) to its own store, and the receiver fetches it over signed requests.
While the `peer` repository is behind its setting, the move stream carries the same files in place
of the set, as [Decisions](#decisions) says. Only the sender records whether the imp moved, and the
receiver waits for the sender's answer before it runs or drops its copy. An imp runs on at most one
host at any time, and at least one host keeps its files until the other has committed.

## Shape

```mermaid
sequenceDiagram
  participant S as sender
  participant R as receiver
  S->>S: stop imp, state sending
  S->>R: open (signed), for a move over a set
  R-->>S: answer: a ticket
  S->>S: capture disk, publish set
  R->>S: fetch set (signed); a stream move sends the stream to R instead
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
ticket. For a ticket whose outcome is `aborted`, it passes only `ask`. The receiver makes the
sender's calls as `POST /move/send/accept`, `/move/send/abort`, `/move/send/ask` and
`/move/send/done`, and each answers `{ outcome, phase }`. The sender counts the receiver's reads
before it decides an `accept`: when they make a whole fetch, an `open` ticket counts as `fetched`.
The sender keeps its record in `move_send_tickets`, `move_send_outcomes` and `move_send_reads`,
which [the storage doc](../architecture/storage/moves.md#the-senders-tickets) describes.

### Opening a move over a set

With `IMP_MOVE_SETS` on, the sender opens the move, where a stream move starts at the receiver. The
sender's start stops the imp, marks it `sending`, and calls `POST /move/open` on the receiver, a
signed call with no ticket that carries the imp's name, its project and the size of its disk. The
receiver answers a set ticket and the time by which its first read must begin, 30 minutes after the
call. The sender captures the disk as a `move-disk` artifact, publishes it as the set
`move/<ticketId>` to its `peer` repository, and records its own ticket last. The ticket is the
sender's record from then on: no undo of the start touches the imp or the set once it exists.

The receiver holds the ticket's secret, so it can present it when it fetches the set. A set ticket
reserves no slot, because only a warm move needs one. The receiver learns that the set is ready by
reading the sender's set index until it finds it.

The sender starts the move only when it can record its ticket at least 10 minutes before the
receiver's first-read deadline. A start that fails, or is cut short by a restart, before the ticket
exists undoes every step, after the artifact and set operations of the start have ended: the imp
stops and is no longer `sending`, and no set or artifact stays held. The receiver's ticket for it
expires unread.

### Receiving a move over a set

The sender's index of the set carries the imp's header in the annotation `dev.impz.move.header`: its
name, project, ID, settings, grants by secret name, boots and the byte length of its disk. A header
for a sleeping imp is refused, because a set carries no memory. The receiver runs one durable
operation per set ticket, `move-receive`, with these steps:

1. Claim: read the sender's index until it appears, then mark the ticket claimed, so the expiry
   leaves it alone. The step fails once the ticket's first-read time has passed.
2. Fetch the set, with the ticket's byte count as the limit.
3. Check the header against the ticket and this host: the name, the project, a free host label, no
   imp of the same ID, the image present, and a disk whose length matches the set's disk and fits
   the ticket's bytes. A refusal sends `abort` to the sender, and keeps the copy until the sender
   answers `aborted`.
4. Create the imp as `receiving` from the disk artifact, with the settings and boots from the
   header. No grant travels in a move over a set, even one whose secret this host holds, and no
   lease does: the receiver logs the secret names it skipped.
5. Accept, then ask until the sender answers. A `moved` answer commits the imp, and an `aborted`
   answer drops it.
6. After `moved`, tell the sender `done`. After either outcome, remove the ticket.

A restart repeats the steps up to the create. The receiver records that a call may have reached the
sender just before its first accept, and only once it can dial the sender, so a sender it no longer
trusts still lets the move be undone. After a restart that finds the record, it `ask`s first, and
accepts again when the ask finds no outcome or the sender refuses the ask. The `move-receive`
reconciler starts an operation for a set ticket that has none. The receiver's startup recovery
leaves set tickets, and the imps they name, to this operation.

The sender aborts a set ticket that no read began within 30 minutes of its record, so a receiver
that never came frees the imp. `moves.send` over a set waits for the commit and answers
`{ ticketId, phase: 'committed' }`; `moves.status` adds `set: { ticketId, phase, outcome }` while a
set move runs. `impz move` uses a set move when the source reports `moveSets`, the imp is running or
stopped, and the command has no `--stop`; a target that takes no set move refuses it.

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
- The receiver never drops its copy or runs the imp on its own judgement. After a restart in
  `fetched` or `accepted`, it calls `ask` until the sender answers. On `moved` it commits, and on
  `aborted` it drops its copy.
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
- The sender's signed `401` says which of two things went wrong: it holds no ticket with that ID, or
  the ticket's secret does not match. A receiver that gets the second keeps its copy and asks again.
  A receiver that gets the first and has not committed drops its copy, but only once the ticket's 24
  h have passed: the sender never removes a `moved` ticket before its `done`, so a missing ticket
  past expiry was aborted.

## Decisions

- **The sender decides.** One host writes the outcome, so a lost accept, a lost answer or a restart
  on either side never leaves two runnable copies, or no host with the imp's files.
- **A move is a publish and a fetch.** While the `peer` repository is behind its setting, as the
  [artifacts design](./artifacts.md#open-questions) says, a move uses the move stream, which sends a
  disk and memory over one long request.

## Builder decides

- The retry backoff for `ask`.
- How `imp-ops/moves` is rewritten over `ArtifactSets`. The ticket table, `require-move-ticket` and
  the warm-host checks stay.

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
