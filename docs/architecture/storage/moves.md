# Moves between hosts

A move transfers the right to run an imp between hosts. The source claims its imp before sending
data. The destination claims its copy when it creates it and makes it runnable only after the source
gives up that right. The source waits for the destination to confirm the commit before removing its
copy, so a lost reply can delay cleanup without letting both hosts run the imp.

```mermaid
sequenceDiagram
    participant S as Source
    participant D as Destination
    S->>D: Open a ticket
    D->>S: Fetch and verify the set
    D->>D: Stage the imp
    D->>S: Accept
    S->>S: Record moved
    S-->>D: Report the outcome
    D->>D: Commit the staged imp
    D->>S: Done
    S->>S: Remove the source copy
```

While the source's claim holds an imp, impd returns `MOVING` for ordinary operations that wait for
the imp's lock. A ticket binds a transfer to the trusted peer and the expected imp name and project.
An artifact set is an index with the move header and the list of artifacts the destination can
fetch.

See [Saved artifacts](./artifacts.md) for artifact holds and
[Durable operations](../state/operations.md) for how impd records work it can resume or undo.

## Tickets and staging

The user authorizes the move through the control API. In production, the hosts use a separate peer
protocol over the tailnet. The receiving host verifies the peer's signature and rejects stale or
replayed requests. For a ticketed call, the peer must also present the ticket secret and sign as the
host named on the ticket. After authentication, the receiving host signs each reply, including
refusals, so its peer can verify which host replied and which request it answered.

Every move goes over an artifact set, for a running, stopped or sleeping imp. `IMP_MOVE_SETS` is on
by default, and a host with it set to `false` refuses to start or open a move, as the source and as
the destination. A move whose ticket was open before the change still finishes. With
`impz move --stop`, the CLI stops the imp first, so it moves without its memory. That stop can end
the imp's leases. Without `--stop`, the source stops a running imp only if its leases allow it. A
move refuses an imp with public exposure.

`POST /move/open` checks the destination name and host label, the offered disk format and available
space. The destination also limits how many live tickets each peer can hold and how many the host
can hold in total. Keep the disk's logical length separate from its storage budget so a sparse disk
can fit even when its length exceeds free space. The destination takes a bounded ZFS stream when
both hosts support it and the source offers it, or takes a disk file when offered. If the
destination stays up, reserve space for the disk from fetch through imp creation. Hold space for the
fetched deltas and their replay through checkpoint creation. At creation, the destination clones the
staged disk, and the clone shares the staged disk's blocks.

Keep the source's start operation responsible for the claim and artifact holds until it records the
send ticket. If the start fails before recording the ticket, the source undoes the start and can
leave a previously running imp stopped. Once the source records the ticket, the move proceeds under
that ticket and the peer can fetch the set. The destination can resume using its ticket after a
restart. It drops an unclaimed ticket when the first-read deadline passes.

## Verifying the copy

The source serves blobs within the ticket's set. Check the index's checkpoint count and disk lengths
against the ticket before fetching blobs listed in the index. Keep the fetched checkpoint history
within the ticket's space limit. The destination verifies the signed index and checks the fetched
bytes against their declared sizes and digests. The destination can reuse an artifact if it holds
one with the same ID and digest. Keep the move header checks separate from those byte checks. Before
staging the imp, the destination checks the imp name and project, and checks for a conflict with a
local imp. The destination checks that the disk length matches the header and that the rounded
length fits the ticket's limit. The destination records the ticket when it creates the imp, so a
retry can find that ticket's copy and leave other tickets' copies alone.

The source sends the image's identity. Either host can lack the image. The source carries the imp's
credential grants in the header and leaves its leases behind. Seal the checkpoint deltas before
opening the ticket. Replay the deltas oldest first on one working disk so checkpoints share
unchanged blocks. Before retrying an interrupted replay, remove the ticket's partial checkpoints and
working disk. Release the checkpoint history only after replay finishes so you can skip replay on a
retry if you no longer hold the history.

The destination restores the grants only when it trusts the source with `--grants` (`is_grants_kept`
on the trusted issuer, which migration 077 adds). The call that starts a move goes to the source
alone, so a destination that restored grants unasked would let a caller on the source attach the
destination's own secrets by name. The create step reads the trusted issuer that the ticket names,
and the settle step reads it again on each try of the commit, because the owner may turn `--grants`
off at any time before the imp commits. When the issuer keeps no grants, or is no longer trusted,
either step removes the staged imp's grants and logs each one as
`grant <secret> not kept: <reason>`. Otherwise the destination restores each grant by its secret's
name, and skips a scoped grant when the destination's secret has another binding. A grant write
replaces the one before it, so a rerun after a restart leaves the same grants, and the grant rows go
with the staged imp when an abort removes it.

## Saved memory

A warm move carries the memory of a sleeping imp. The destination checks whether the saved VM can
load on its Firecracker version, host kernel and CPU, and whether the storage paths and network
match what the VM will reopen. The destination refuses a snapshot with an IPv6 prefix because the
saved address belongs to the source host. The destination reserves the source's slot, the position
that determines the imp's host-side network identity. The source refuses a warm move from a private
network or a memory fork awaiting its first wake. Before making the copy runnable, the destination
checks that the received memory and guest link fit its host. Before installing a transferred system
drive under its hash, the destination verifies the hash. A committed warm copy stays asleep with its
memory available for the next wake. See [Guest lifecycle](../guests/lifecycle.md) for wake and
[Guest networking](../network/guest-networking.md) for the guest link.

## The source's outcome

The source records completed blob reads while the ticket is unexpired. On `accept`, the source can
count an artifact that the destination reused in full, even if the destination read some of its
parts for another artifact. The source refuses `accept` if a partial read includes parts that the
destination read for no complete artifact. Use these records to check what the source served. The
destination sends `accept` after it has verified and staged its own copy.

In one transaction, record the source's `moved` outcome and change the claim on its imp so that the
owner may only remove that copy. The source can accept, abort or expire the move while the outcome
is undecided. If the source aborts first, it ends its claim and the destination drops its copy. If
the source accepts first, it refuses to take the imp back. The destination commits locally on the
`moved` outcome and sends `done` so the source can remove its imp and release the set. Keep any
recorded outcome after the ticket expires so the destination can still learn it.

Before sending `accept`, record that the request may reach the source. After a lost reply or a
restart, keep the staged copy and use `ask` to learn the recorded outcome. If the reply has no
outcome, the destination can retry `accept`. If the source reports a missing ticket in a signed
reply, count the reply as an abort only after the receiver can establish that the ticket has lapsed.
On a timeout or other refusal, the destination keeps the outcome unresolved. The source records a
request for cleanup before removing its copy, so a restart can finish an interrupted `done`.

If verification fails before accept, the destination asks the source to abort. If the abort reply is
lost, the destination holds the fetched artifacts while it retries.

## Upgrades with an open move

A move mark, an open ticket or an unfinished start operation can leave both hosts with a claim to
the same imp, and impd can't tell which host owns it. When migration 090 finds any of these, it
fails and impd doesn't start. The database stays as it was, and the error message names each imp,
ticket and operation with the way to settle it. Run the impd release that the message names, settle
each of them, then upgrade.

`deploy/upgrade.sh` runs the migration's query on the host that is still running, before it puts any
imp to sleep, and refuses with the same lines. A release before `v9.0.0-rc.16` has no SQLite client
in its image, so on such a host the new impd makes the first check, when it starts.

Migration 078 ends a move that an impd from before set moves had under way on its direct stream. The
source takes the mark off its imp, which stays as the move found it. When the commit had already
gone out, the destination may hold the imp too, so the source marks its imp `moved` instead, and the
imp refuses a start. impd logs a warning for it. Clear the mark with `impz move --abort`, then, when
the destination holds the imp, remove this copy with `impz remove`.
