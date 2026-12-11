# Moves between hosts

A move transfers the right to run an imp between hosts. The source marks its imp before sending
data. The destination marks its copy when it creates it and makes it runnable only after the source
gives up that right. The source waits for the destination to confirm the commit before removing its
copy, so a lost reply can delay cleanup without letting both hosts run the imp.

```mermaid
sequenceDiagram
    participant S as Source
    participant D as Destination
    alt Move over a set
        S->>D: Open a ticket
        D->>S: Fetch and verify the set
        D->>D: Stage the imp
        D->>S: Accept
        S->>S: Record moved
        S-->>D: Report the outcome
        D->>D: Commit the staged imp
        D->>S: Done
    else Direct stream
        S->>D: Stream under a receive ticket
        D->>D: Stage the imp and verify the stream as it arrives
        D-->>S: Return the receipt
        S->>S: Check the receipt and mark moved
        S->>D: Commit
        D-->>S: Confirm the committed imp
    end
    S->>S: Remove the source copy
```

When an imp carries a move mark, impd returns `MOVING` for ordinary operations that wait for its
lock. A ticket binds a transfer to the trusted peer and the expected imp name and project. An
artifact set is an index with the move header and the list of artifacts the destination can fetch.

See [Saved artifacts](./artifacts.md) for artifact holds and
[Durable operations](../state/operations.md) for how impd records work it can resume or undo.

## Tickets and staging

The user authorizes the move through the control API. In production, the hosts use a separate peer
protocol over the tailnet. The receiving host verifies the peer's signature and rejects stale or
replayed requests. For a ticketed call, the peer must also present the ticket secret and sign as the
host named on the ticket. After authentication, the receiving host signs each reply, including
refusals, so its peer can verify which host replied and which request it answered.

The CLI uses the source's `IMP_MOVE_SETS` setting to choose a set move for a running, stopped or
sleeping imp. The destination can refuse to open a ticket when its setting is off. The hosts can
finish moves on tickets that were open when the setting changed. The CLI uses the direct stream with
`impz move --stop`, which can end leases to move the imp without its memory. A set move stops a
running imp only if its leases allow it. Both paths refuse an imp with public exposure.

For a set move, `POST /move/open` checks the destination name and host label, the offered disk
format and available space. The destination also limits how many live tickets each peer can hold and
how many the host can hold in total. Keep the disk's logical length separate from its storage budget
so a sparse disk can fit even when its length exceeds free space. The destination takes a bounded
ZFS stream when both hosts support it and the source offers it, or takes a disk file when offered.
If the destination stays up, reserve space for the disk from fetch through imp creation. Hold space
for the fetched deltas and their replay through checkpoint creation. At creation, the destination
clones the staged disk, and the clone shares the staged disk's blocks.

Keep the source's start operation responsible for the mark and artifact holds until it records the
send ticket. If the start fails before recording the ticket, the source undoes the start and can
leave a previously running imp stopped. Once the source records the ticket, the move proceeds under
that ticket and the peer can fetch the set. The destination can resume using its ticket after a
restart. It drops an unclaimed ticket when the first-read deadline passes.

## Verifying the copy

For a set move, the source serves blobs within the ticket's set. Check the index's checkpoint count
and disk lengths against the ticket before fetching blobs listed in the index. Keep the fetched
checkpoint history within the ticket's space limit. The destination verifies the signed index and
checks the fetched bytes against their declared sizes and digests. The destination can reuse an
artifact if it holds one with the same ID and digest. Keep the move header checks separate from
those byte checks. Before staging the imp, the destination checks the imp name and project, checks
for a conflict with a local imp. The destination checks that the disk length matches the header and
that the rounded length fits the ticket's limit. The destination records the ticket when it creates
the imp, so a retry can find that ticket's copy and leave other tickets' copies alone.

In a set move, the source sends the image's identity. Either host can lack the image. The source
carries the imp's credential grants in the header and leaves its leases behind. Seal the checkpoint
deltas before opening the ticket. Replay the deltas oldest first on one working disk so checkpoints
share unchanged blocks. Before retrying an interrupted replay, remove the ticket's partial
checkpoints and working disk. Release the checkpoint history only after replay finishes so you can
skip replay on a retry if you no longer hold the history. For a direct stream, require the image on
the source. The stream can supply a missing image and carry checkpoints and grants. The source
checks the destination's advertised capabilities before streaming.

The destination of a set move restores the grants only when it trusts the source with `--grants`
(`is_grants_kept` on the trusted issuer, which migration 077 adds). The call that starts a set move
goes to the source alone, so a destination that restored grants unasked would let a caller on the
source attach the destination's own secrets by name. A stream needs no such opt-in, because
`moves.receive` is a call on the destination by someone who may manage it. The create step reads the
trusted issuer that the ticket names, and the settle step reads it again on each try of the commit,
because the owner may turn `--grants` off at any time before the imp commits. When the issuer keeps
no grants, or is no longer trusted, either step removes the staged imp's grants and logs each one as
`grant <secret> not kept: <reason>`. Otherwise the destination restores the grants by the same rules
as a stream: a scoped grant is skipped when the destination's secret has another binding. A grant
write replaces the one before it, so a rerun after a restart leaves the same grants, and the grant
rows go with the staged imp when an abort removes it.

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

## The source's outcome for a set move

The source records completed blob reads while the ticket is unexpired. On `accept`, the source can
count an artifact that the destination reused in full, even if the destination read some of its
parts for another artifact. The source refuses `accept` if a partial read includes parts that the
destination read for no complete artifact. Use these records to check what the source served. The
destination sends `accept` after it has verified and staged its own copy.

Keep the source's `moved` outcome and the source imp's `moved` mark in the same transaction. The
source can accept, abort or expire the move while the outcome is undecided. If the source aborts
first, it clears its mark and the destination drops its copy. If the source accepts first, it
refuses to take the imp back. The destination commits locally on the `moved` outcome and sends
`done` so the source can remove its imp and release the set. Keep any recorded outcome after the
ticket expires so the destination can still learn it.

Before sending `accept`, record that the request may reach the source. After a lost reply or a
restart, keep the staged copy and use `ask` to learn the recorded outcome. If the reply has no
outcome, the destination can retry `accept`. If the source reports a missing ticket in a signed
reply, count the reply as an abort only after the receiver can establish that the ticket has lapsed.
On a timeout or other refusal, the destination keeps the outcome unresolved. The source records a
request for cleanup before removing its copy, so a restart can finish an interrupted `done`.

If verification fails before accept, the destination asks the source to abort. If the abort reply is
lost, the destination holds the fetched artifacts while it retries.

## The destination's commit for a direct stream

The destination stages the imp while receiving the stream. It checks the signed parts, frame order
and file digests before issuing a receipt. The destination signs the receipt with the ticket secret.
The source checks the imp identity, file hashes and byte counts in the receipt against what it sent.
It saves the receipt and marks the imp `moved` before requesting commit. Keep that receipt across a
restart. The source removes its copy only after it verifies that the destination's signed commit
reply identifies the same imp as the saved receipt. If the destination reissues a ticket for a copy
still awaiting commit, the source can resume the move without resending the disk.

For a staged imp, the destination settles commit and abort under the same imp lock. On commit, the
destination makes the ticket's staged copy runnable. If it receives an abort for a committed ticket,
it replies with that outcome so the source can finish safely. If the stream failed before the source
received a receipt and may have reached the destination, keep the move mark on the source imp until
a signed abort reply confirms abort or returns HTTP status `401`. Once the source records the
receipt and marks the imp `moved`, a missing ticket leaves the outcome unresolved.
