# Moves between hosts

A move gives another host the right to run the same imp. The source fences its copy with a move
mark, and the destination stages its copy behind a mark of its own. The destination can make its
copy runnable once the protocol establishes that the source has given up that right. The source
keeps its copy until it has confirmation that the destination committed, so a lost reply can delay
cleanup without letting both hosts run the imp.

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
        D->>D: Verify and stage the imp
        D-->>S: Return the receipt
        S->>S: Check the receipt and mark moved
        S->>D: Commit
        D-->>S: Confirm the committed imp
    end
    S->>S: Remove the source copy
```

A move mark makes ordinary imp operations that wait for the imp lock fail with `MOVING`. A ticket
binds a transfer to the trusted peer and the expected imp name and project. An artifact set is an
index that carries the move header and names the artifacts the destination can fetch.

See [Saved artifacts](./artifacts.md) for artifact holds and
[Durable operations](../state/operations.md) for how impd records work it can resume or undo.

## Tickets and staging

The user authorizes the move through the control API. In production, the hosts use a separate peer
protocol over the tailnet. A host checks the peer's signature and rejects stale or replayed
requests. For a ticketed call, the peer must also present the ticket secret and sign as the host
named on the ticket. After authentication, the host signs its reply for that request, including
refusals, so the other host can verify who answered and which request the reply belongs to.

The CLI chooses a set move from the source's `IMP_MOVE_SETS` setting for a running, stopped or
sleeping imp. The destination can refuse the open when its setting is off. Open tickets can finish
after the setting changes. The CLI uses the direct stream with `impz move --stop`, which can end
leases to move cold. A set move stops a running imp only if its leases allow it. Both paths refuse
an imp with public exposure.

For a set move, `POST /move/open` checks the destination name and host label, the offered disk
format and available space. It also limits how many live tickets a peer and the host can hold. Keep
the disk's logical length separate from its storage budget so a sparse disk can fit even when its
length exceeds free space. The destination takes a bounded ZFS stream when both hosts support it and
the source offers it, or takes a disk file when offered. Without a restart, the destination holds
room from fetch through creation, when the imp clones the staged disk and shares its blocks.

Keep the source's start operation responsible for the mark and artifact holds until it records the
send ticket. A failure before that boundary unwinds the start, which can leave a previously running
imp stopped. A recorded ticket takes over the move and makes the set available to its peer. The
destination can pick up its ticket after a restart and drops an unclaimed ticket when the first-read
deadline passes.

## Verifying the copy

For a set move, the source serves blobs within the ticket's set. The destination checks the signed
index and checks fetched bytes against their declared sizes and digests. It can reuse an artifact it
already holds when the ID and digest match. Keep the move header checks separate from those byte
checks. A valid set can still give the wrong imp name or project, collide with a local imp, refer to
a missing image, or carry a disk whose length differs from the header or whose rounded length
exceeds the ticket's limit. The destination checks those facts before it creates the staged imp and
records the ticket on the imp as part of creation, so a retry can find its own copy and leave
another ticket's copy alone.

A set move requires the image on the destination and leaves checkpoints, credential grants and imp
leases behind. A direct stream can supply a missing image and carry checkpoints and grants. The
source checks the destination's advertised capabilities before streaming.

## Saved memory

A warm move carries the memory of a sleeping imp. The destination checks whether the saved VM can
load on its Firecracker, kernel and CPU, and whether the storage paths and network match what the VM
will reopen. It reserves the source's slot, the position that gives the imp its host-side network
identity. The source refuses a warm move from a private network or a memory fork awaiting its first
wake. Before making the copy runnable, the destination checks that the received memory and guest
link fit its host. It verifies the hash of any transferred system drive before installing it under
that hash. A committed warm copy stays asleep with its memory available for the next wake. See
[Guest lifecycle](../guests/lifecycle.md) for wake and
[Guest networking](../network/guest-networking.md) for the guest link.

## The source's outcome for a set move

The source records completed blob reads while the ticket is unexpired. At accept it can account for
a whole artifact that the destination reused locally, even if some of its parts were read for
another artifact. A partial read blocks acceptance if it includes parts that the destination read
for no complete artifact. These records show what the source served. The destination sends `accept`
after it has verified and staged its own copy.

Keep the source's `moved` outcome and the source imp's `moved` mark in the same transaction. Accept,
abort and expiration compete for that decision. If abort wins, the source clears its mark and the
destination drops its copy. If accept wins, the source refuses to take the imp back. The destination
commits locally on the `moved` outcome and sends `done` so the source can remove its imp and release
the set. Expiry leaves a decided outcome intact so the destination can still learn it.

Record that `accept` may reach the source before sending it. After a lost reply or a restart, keep
the staged copy and use `ask` to learn the recorded outcome. An answer without an outcome can lead
to another accept. A signed reply that names a missing ticket counts as an abort only after the
receiver can establish that the ticket has lapsed. Timeouts and other refusals keep the decision
unresolved. The source records a request for cleanup before removing its copy, so a restart can
finish an interrupted `done`.

If verification fails before accept, the destination asks the source to abort. After a lost abort
reply, the destination keeps the fetched artifacts held during retries.

## The destination's commit for a direct stream

The destination verifies the signed parts, frame order and file digests before it issues a receipt.
The receipt is signed with the ticket secret. The source compares the receipt's imp identity and
file hashes and byte counts with what it sent, then saves it and marks the imp `moved` before
requesting commit. Keep that receipt across a restart. The source removes its copy only after a
signed commit reply names the imp in the saved receipt. A reissued ticket for a copy still awaiting
commit lets the move resume without sending the disk again.

For a staged imp, the destination settles commit and abort under the same imp lock. A commit makes
the ticket's staged copy runnable. An abort that finds a committed ticket returns that outcome, so
the source can finish safely. If the stream failed before the receipt and may have reached the
destination, keep the source fenced until a signed abort reply confirms abort or has HTTP status
`401`. Once the source records the receipt and marks the imp `moved`, a missing ticket leaves the
outcome unresolved.
