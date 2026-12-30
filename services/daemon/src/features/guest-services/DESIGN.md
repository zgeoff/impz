# Guest service addresses and saved lists

The [guest services design](../../../../../docs/design/features/guest-services.md) defines the
procedures and recovery rules. The guest agent supervises each service. The core imp record holds
each service port so the wake proxy can route to a sleeping imp.

The mutation queue is keyed by imp ID and service name. An addressed add commits its provisional
port and pending row before opening the guest. The row records the prior port, the kind of mutation
and an attempt ID. After the guest acknowledges preparation, impd records that it can send the
mutation. A completed add writes the ID with its definition.

An explicit guest refusal restores the prior port. After a restart, impd reads the prior port from
SQLite and clears the reservation if the mutation could never have reached the guest. A dispatched
checked attempt requires reconciliation under the agent's mutation lock. The attempt ID
distinguishes a completed add from an identical preexisting service. The core checks the VM and
attempt before applying a guest observation. Failed guest observations leave their rows open while
the listing and other reconciliations continue. Settlement writes the port and removes the row in
one commit. A move refuses open rows after taking the move claim. The portable backup manifest
excludes ports with open rows, using the same SQLite copy for both.

A live disk or memory fork reads settled service ports and holds them through capture. Guest
Services takes the hold in the same transaction that checks for open reservations. A fork with an
open reservation returns `BUSY` before capture. Start a stopped source or wake a sleeping source,
list its services while it is running, and retry after settlement. While the hold is active, a new
reservation returns `BUSY`. Checkpoint forks carry the current definition with the saved disk.

Service listing rereads the guest if the address state changes during observation. A portless add
can leave the addresses unchanged. A list that observed an orphan just before that add can return
that earlier observation. A recorded list includes published addresses without a listed service,
including unsettled addresses. An open reservation sets `isUnsettled: true` on the matching service
or address entry.

An exec-only mutation lists services before asking for a change. The checked calls resolve users,
check the actual definition on restart and pass the resolved non-root credentials to the runner. The
same guest-side mutation lock governs authorization and the change.

When the feature is installed, sleep captures the list once in durable snapshot metadata. The stop
hook reads that list when it writes the saved row, including during recovery. Older snapshots still
use the metadata reader. The snapshot encoder stores service environment keys for both sleep and
memory forks. Both feature tables stay with their host and cascade when the imp is removed.

The feature migration creates both tables and preserves settled ports and image metadata. Restore
checks the table shapes and cascading foreign keys before swapping in the database.
