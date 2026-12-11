# Moves

A move takes an imp from one host's impd to another's over the tailnet. A stopped imp moves cold and
boots cold on the target. A sleeping imp moves warm, with its memory, between hosts that can load
it. A running imp moves only once it is stopped or asleep. The
[hosts guide](../../guides/hosts.md#moves) covers what a move keeps and how to run one. This doc
covers the protocol in `moves/`.

## The steps

```mermaid
sequenceDiagram
  participant CLI
  participant S as source impd
  participant T as target impd
  CLI->>S: prepare: mark the imp sending
  CLI->>T: receive: issue a ticket
  CLI->>S: send, with the ticket
  S->>T: offer
  S->>T: the stream, in parts
  T-->>S: a signed receipt
  S->>S: mark the imp moved
  S->>T: commit
  T->>T: unmark the imp
  S->>S: destroy its copy
```

The CLI makes the first three calls (the receive issues the ticket, and is not the peer route
`receive`), each with that host's own saved token, so the two impds never share a token. A receive
takes in an image and grants, which are host-wide, so it needs `manage` scope on the whole target.
Each host must trust the other's key first ([host trust](../../guides/hosts.md#trusting-a-host)),
and the CLI names each issuer in the calls: `from` on the receive, `peer` on the send. The source
then talks to the target on routes that take no token. Each request carries the ticket and an RFC
9421 signature of the source's host key, and the target answers only a peer on the tailnet, judged
by the connected socket's address, never by a header or a lookup. The target signs each answer for
the request it answers, and the source refuses an answer that no trusted key signed.
[Host trust](../../design/identity.md#host-trust) holds the checks and their order.

The offer, the commit and the abort are the procedures of a typed oRPC contract that both impds
share, and each goes as a plain JSON POST to a fixed path. The stream goes beside the contract, as
plain POSTs of raw frames to the fourth peer route, `receive`, behind the same ticket check, because
oRPC holds a file input whole in memory. Those paths and bodies are the ones an impd of an earlier
release sends and reads, so hosts on different releases move imps both ways. Each error body also
carries its text under `error`, the only field an earlier source reads. The source reads an earlier
target's bare `error` bodies, and its 409 for the abort of a committed move, as the same answers.

The target answers the offer with whether it needs the image and what it can keep: an elastic imp's
max memory, the imp's leases, and the `public` egress policy. Before the stream starts, the source
refuses to send an imp that would land on the target with less, and starts again an imp its prepare
stopped. A warm move of an imp on a private network is refused, since its peers stay behind.

## The set reads

A receiver fetches a set from the sender through two signed GET routes, `/move/set/index` and
`/move/set/blob/<sha256 hex>`, beside the stream move's four peer routes. The sender answers only
the host that the sender's ticket names, for the set `move/<ticketId>`, in the order that
[Host trust](../../design/identity.md#host-trust) lists, with the `fetch` call. With `IMP_MOVE_SETS`
on, the sender publishes the set before it records the ticket, so these routes have a set to serve.

A blob counts as read only when its stream ends. The sender writes a row in `move_send_reads` as the
last chunk leaves, and fails the stream when the write fails, so a receiver never takes a read for
complete that the sender did not record. A receiver that holds an artifact of the set already never
reads that artifact's parts, so reads alone leave its ticket `open`. The receiver's accept settles
that: when the receiver has read every manifest and config, and the parts of each artifact in full
or not at all, the sender takes the accept. The sender cannot tell a part that the receiver skips
from one it has not reached yet, so the receiver's accept is what says its fetch ended.

## The receiver's set tickets

A receiver's `move_tickets` row has a `kind`: `stream` for a ticket that `moves.receive` mints, and
`set` for one that a signed `POST /move/open` mints. A set ticket keeps its secret in `set_secret`,
because the receiver presents it on its later fetch, and has no imp. A cold set ticket has no slot,
and a warm one reserves the sender's slot. Its `bytes` is the data that the move transfers, which
sets the room the open call asks of the host, and its `disk_bytes` is the length of the imp's disk,
which bounds the set's declared size and the header's disk. Its `stream_by` is the first-read
deadline that the open call answered, and the `move-ticket-expiry` reconciler removes a set ticket
that no read began by then. The stream routes refuse a set ticket as unknown, and the stream's claim
takes only a `stream` ticket. The open call writes the nonce, checks that the signing key is still
trusted, counts the live set tickets and inserts the row in one transaction. Migration 067 adds
`kind` and `set_secret`, and the `url` of `trusted_issuers`. Migration 068 adds `disk_bytes`.

A set ticket's `format` is the form of the disk that the receiver picked at open: `disk` for the
disk file, or `zfs-stream` for a `zfs send` stream, which a ZFS receiver picks when the sender
offers one. A `zfs-stream` ticket keeps the stream's bound in `stream_bytes`. Its `bytes` counts
that bound in place of the disk's data, and the fetch holds the bound as the quota of its staging
dataset. Migration 074 adds `format` and `stream_bytes`.

A set ticket for an imp with checkpoints records their number in `checkpoints`, the history's bytes
in `checkpoint_bytes`, and the largest checkpoint disk in `max_checkpoint_disk_bytes`. Its `bytes`
counts `checkpoint_bytes` twice, and the fetch's bound counts it once. Migration 076 adds the three
columns.

## The receiver's operation

The receiver runs one durable operation, `move-receive`, for each set ticket, with the ticket's ID
as its parameter. The step results hold the claim time, the artifact IDs of the fetch and its index
annotations, and the outcome. The fetch holds its artifacts under `set:move-receive/<ticketId>`
until the `replay` step after the create releases them. The create takes the disk artifact for the
imp, and releases only the disk's share of the room the ticket holds. The `replay` step keeps the
room of twice `checkpoint_bytes` that the fetch took. After a restart it removes the working disk
and the checkpoints that the cut run left, then takes `checkpoint_bytes` once, since the fetched
deltas already take theirs on disk. It applies each delta to a working disk named
`replay-<ticketId>`, which the storage sweep keeps while the ticket lives, and captures each result
as a checkpoint held by the imp. The undo of each step before the accept sends `abort`, waits for
the sender's `aborted`, and only then removes what the step made. A step that may have accepted
leaves the staged imp and the ticket for `ask` to settle. The reconciler `move-receive` starts an
operation for each set ticket that has none, on each run. After a restart, impd resumes each open
`move-receive` operation in the background once its move service is built, so a receiver that waits
on its sender never holds up the start of impd.

## The sender's tickets

A ticket that the receiver minted opens the sender's record of a move. `recordSendTicket` takes the
ticket for an imp that is `sending` already, whose set `move/<ticketId>` is published to `peer`, and
stores the ticket's hash with the receiver's issuer in `move_send_tickets`, with the imp's name and
project for the audit of the receiver's calls. The row has no foreign key to the imp, because the
sender removes the imp and still answers from the row.

The sender moves a ticket's phase only through these writes:

- **open to fetched:** the last blob of the set's closure that the receiver reads to its end, in the
  same transaction as that read's row.
- **fetched to accepted:** an `accept`, in the transaction that writes the outcome `moved` and marks
  the imp `moved`. Before the phase table decides an `accept`, the sender counts the receiver's
  reads. When they make a whole fetch, an `open` ticket counts as `fetched`, and the `accept` takes
  it straight to `accepted`. When they don't, the table refuses the `accept` on an `open` ticket.
- **accepted to committed:** a second write, as the `accept` builds its answer. A restart or the
  ticket's expiry between the two writes leaves `accepted`, and the next `ask` answers `moved` and
  writes the second.

The sender writes a ticket in one transaction per step, at one instant. It reads the clock once,
after the transaction holds the database, and checks `expires_at` and stamps each time in the
transaction with that one reading. SQLite runs one transaction at a time, so a clock that moves
while the transaction runs changes nothing. Each transaction decides before its first write, so its
writes all land or it rolls back: `moved` always lands with `accepted`, and an `aborted` ticket
stays `open` or `fetched`.

No write lands on a ticket past `expires_at`, except the writes of `ask` and `done`, and an
`aborted` from the expiry or from an `abort` through the API. The receiver's `accept` or `abort` on
an expired ticket writes nothing and answers `410`. A read that ends after the expiry writes no row.

`move_send_outcomes` holds one outcome per ticket, written with an insert that does nothing on
conflict and then read back in the same transaction. The first writer wins, and each call that the
[phase table](../../design/moves.md#phases) passes answers with the outcome on record. A call that
the table refuses, such as an `accept` after `aborted` or an `abort` after `moved`, gets a `403`
with no outcome, and the receiver then learns the outcome from `ask`. Expiry comes first: an
`accept` after the ticket's expiry gets a `410`, even on an `aborted` ticket. An `abort` that writes
`aborted` also takes the imp's `sending` mark off and releases the set in that transaction. A `done`
on a `moved` ticket sets `done_requested_at`, removes the imp, then the set, and sets `done_at`;
startup finishes a `done` that a restart cut short.

While an imp has a ticket that is neither `aborted` nor done, only that ticket's calls change its
move state. Startup recovery leaves the imp alone, and `prepare`, `send` and `resume` refuse it. An
`abort` through the API writes `aborted` with the same write as the receiver's, and refuses when the
outcome on record is `moved`. A reconciler records `aborted` for each ticket past its expiry that
has no outcome, at startup and each minute. The same reconciler removes a ticket that is `aborted`,
or `moved` with `done_at` set, with its reads and outcome, a fixed time after its expiry. A `moved`
ticket without `done_at` stays, because the sender keeps the imp's files until the `done` finishes.

## What a restart does to a move over a set

Kill rounds in `create-set-move-receive.test.ts` cut impd on either host at each step, before and
after its commit, and drop the last reply of each call. After every cut, the imp runs on at most one
host, and one host still has its files. Read the [moves design](../../design/moves.md) for the steps
and the rules these cuts test.

- **The sender's start, before `record`:** a restart fails the `move-start` operation and undoes its
  steps, so the imp stays on the sender with its checkpoints, and with no mark, set, captured disk
  or checkpoint history. If `open` already ran, the receiver's ticket stays until its first-read
  deadline, and then the receiver drops it, because no set was ever readable.
- **The sender's `record`:** the step resolves from the ticket's row. When the row was written, the
  start succeeds, whichever side of the step's own commit the cut fell, and the receiver then
  carries the move to its commit.
- **The sender's routes:** `ask` and `abort` each write in one transaction. `accept` writes `moved`
  with the phase `accepted` in one, and the phase `committed` in a second, so a cut between the two
  leaves `accepted`, which the receiver's `ask` takes to `committed`. `done` marks its removal in
  one transaction and, after it removes the imp, writes `done_at` in another. A cut leaves each
  write whole or not written at all. A reply that a cut or a drop lost is not repeated: the receiver
  asks, and the ask answers with the outcome on record and takes an `accepted` ticket to
  `committed`. A repeated `abort` or `done` gets the same answer again. Startup finishes a `done`
  whose imp removal ran and whose `done_at` did not.
- **The receiver's operations:** a restart reruns each step of `move-receive` and of its fetch up to
  the `accept`, and those steps undo their work when the move is given up. A rerun of `replay` drops
  the checkpoints an earlier run made, and starts from an empty working disk. A run releases the
  fetch's hold on the history only after its checkpoints are made, so a rerun that finds that hold
  gone skips the replay. An undo whose removal of the staged imp fails throws, so the next run or
  recovery tries it again. From the `accept` on, the receiver asks the sender first, and acts only
  on its answer.
- **A delayed `accept`:** an `accept` that reaches the sender after the receiver restarted and asked
  takes the outcome as any other call does, since the first writer wins. The sender records one
  outcome, and only the host it names runs the imp.

## The stream

The stream carries a header, then each file as frames of its data blocks with a hash at its end: the
image when the target asked for it, each checkpoint oldest first, then the disk, and for a warm move
the memory snapshot. Only the blocks that hold data cross the network, so a sparse disk's holes
never do. The target writes each checkpoint over the imp's disk block by block and checkpoints it,
so the checkpoints share every block they shared on the source. The stream goes as a series of
bounded POSTs, so no request body ever has to fit a whole disk. Each part carries its
`Content-Digest`, and the target reads the part whole and compares the digest before any byte
reaches the stream's reader. The target counts the bytes against the ticket and checks each file's
hash.

The target answers a part once it has read it, and the finish once the whole stream is on its disk,
so an answer can stay silent for minutes on a large disk. The source therefore lifts its fetch's
limit on a silent answer and gives each request to the target a deadline of its own, longer for a
part and the finish than for the offer, the commit and the abort.

The header carries the imp's settings, its grants by secret name with each one's filter and scope,
its leases with the time each has left, and its last cold boots, so a session client from before the
move learns that the next boot ended its output
([sessions](../guest/sessions.md#generations-boots-and-offsets)). The target ends each lease that
long after its own clock read the header, so clock skew between the hosts has no effect. The target
gives the imp a jail uid of its own.

The target makes a grant only for a secret it has by that name, and logs each grant it skips. It
makes a scoped grant only when that secret has the client ID, installation ID and permission set of
the source's secret, and gives the grant the repo IDs the source's grant had pinned. It skips a
scoped grant whose scope holds a key or a kind it doesn't know, because that key could narrow the
scope. A source from 9.0.0 sets `grantsScoped` in the header. When the header has it, the target
skips a grant without a scope whose secret is a `github-app` secret. When it doesn't, the target
gives that grant every repo, which is what the grant covered before scopes.

## One live copy

A move never lets more than one copy run. Both copies exist from the stream until the commit, and
neither may run then.

| Source    | Target               | Who may wake the imp                          |
| --------- | -------------------- | --------------------------------------------- |
| `sending` | none, or `receiving` | Nobody. An abort takes the source's mark off. |
| `moved`   | `receiving`          | Nobody. A commit or an abort ends it.         |
| gone      | none                 | The target.                                   |

A marked imp's lock refuses every call with `MOVING`, except the move's own steps, so no start,
wake, stop, fork, checkpoint or restore runs, and its egress policy and grants can't change, since
the header carries the ones the send read. The marked imp keeps its row, so the storage sweep keeps
every file the send reads.

The source marks the imp `moved` only once it has checked the receipt: a MAC over the files' hashes,
keyed with the ticket's secret, which only the two hosts know. So a receipt that checks came from
the target, which holds every byte. The commit is idempotent: a target that committed answers a
second commit, and an abort, with the fact that it committed, and the source destroys its copy on
that answer, wherever it comes from. On the target, the commit and the abort run under the imp's
lock, so they never cross, and the commit takes the mark off and spends the ticket in one
transaction.

Tickets have windows: one to start the stream, one between parts, and one for the commit. The target
stores only the ticket's hash, and the source keeps the whole ticket, since it needs the secret
again to check the receipt and, after a restart, to commit or abort. A reissue gives a new ticket
for a commit whose window ran out, and `impz move --resume` finishes a move with it.

## Recovery

A crash on either side leaves marks that show where the move stood. The source also keeps the step
of each send in its database. A prepare writes the row at `prepared`. The source allows only two
changes between steps, `prepared` to `streaming` and `streaming` to `sent`, which one table holds,
and refuses any other. A send that ends removes its row from whatever step it reached: a commit from
`sent`, and an abort or a refusal from any step.

```mermaid
stateDiagram-v2
  [*] --> prepared: prepare
  prepared --> streaming: send
  streaming --> sent: receipt checked
  sent --> [*]: commit
  prepared --> [*]: abort or refusal
  streaming --> [*]: abort or refusal
  sent --> [*]: abort
```

The send's row also records whether its prepare stopped a running imp. At start the source acts on
each step in the background:

- **prepared:** the source keeps the mark, so the send that follows the restart goes as it would
  have, and an imp the prepare stopped starts again when the offer ends the send, as
  [the steps](#the-steps) say.
- **streaming:** the parts sent so far cannot resume, so the source aborts the send at the target
  and takes the mark off once the target confirms.
- **sent:** the source retries the commit.

The target settles its side before it serves the API: it removes a staged imp whose stream has no
receipt, deletes unused tickets past their window, and clears its stream files. A staged imp with a
receipt stays until the source commits or aborts it. Each staged imp's row records the ticket that
created it, and a failed or aborted receive removes only its own ticket's copy, so two tickets that
name one imp ID never remove each other's.

## Warm moves

A warm move puts the imp into the same slot on the target. The snapshot holds the slot's tap,
addresses and MAC, and each tap's MAC comes from its slot, so the guest's neighbour entry for its
gateway holds ([networking](../network/networking.md#addressing)). The ticket keeps the slot for the
imp while its stream runs. The CPU, host kernel and Firecracker version in the snapshot are checked
against the target four times: at the prepare, at the receive, in the header, and last by the wake's
own check, so a snapshot that got past the others still boots cold and never faults
([snapshot identity](../lifecycle/sleep-and-wake.md#snapshot-identity)). The snapshot's record goes
last, and the commit sets the imp `sleeping` only once the record reads whole. The imp's first wake
on the target installs the target's broker CA in the guest before the wake returns, because until
then the guest trusts the source's. When the install fails, the imp still wakes, and each later wake
tries the install again until one succeeds.

A warm move trusts the source with the target host, not only with the imp. The VM state is
Firecracker's own format, which the target does not parse, and the paths in it are what the target's
Firecracker opens at the load. The jailer keeps that load to the imp's own chroot and uid; without
it the load has impd's rights. So warm moves run only between hosts that trust each other.

## ZFS

Between two ZFS hosts, the disk and checkpoints go as `zfs send` streams instead of files. An imp's
snapshots do not sit in one line. A restore retires the old disk and clones a checkpoint in its
place, so the snapshots spread over datasets linked by origins, which a recursive send cannot
follow. The source sends them in the order ZFS made them, each incremental from an earlier one on
its dataset, from its dataset's origin when that is in the set, or else in full. In the header, each
stream's base is a number, never a dataset name, and the target names each snapshot itself. A forked
disk's first stream is full, so no other imp's data goes along.

`zfs recv` commits when it reads a stream's end, not when its input closes, so the target holds back
each stream's last frame until its hash matches, and a stream that fails its hash never reaches the
pool whole. Every other pair of backends sends files: a ZFS source mounts read-only clones of its
snapshots, as a backup does, and a ZFS target writes files over an empty disk dataset.

A move over a set between two ZFS hosts carries the disk as one full `zfs send` of the move-disk's
`@base`, with no flags, as [the moves design](../../design/moves.md#opening-a-move-over-a-set) sets
out. Each read of that blob runs the send again from the same snapshot, which lives as long as the
artifact. The receiver checks the stream's begin record before `zfs recv` reads a byte, and refuses
anything but one full stream of one filesystem. It makes a staging dataset named for the fetch, with
the ticket's bound as its quota, and receives the stream into a child of it with `zfs recv -u`
alone. As the stream move's target does, the fetch holds back the stream's end until its length and
digest match.

After the receive, the receiver refuses a child that is not one filesystem with one snapshot,
`@base`, whose root holds a regular `rootfs.ext4` of the disk's length and at most the image's
`config.json` beside it. A refusal or an undo destroys the staging dataset with all it holds. The
commit renames the child to the artifact's dataset, and a fetch that a restart reruns receives the
stream again from nothing.
