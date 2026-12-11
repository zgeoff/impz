# Imp events

When impd logs a change to an imp row, it stores the change and its event in the same SQLite
transaction. Clients can resume from a valid cursor after impd restarts. Daemon services share a
read position, and clients can resume from their own cursors. The log keeps a limited history, so a
client that loses its place rebuilds its view from current state.

```mermaid
flowchart LR
    Write[Committed change with an imp event] --> Log[Event log]
    Write --> State[Current state]
    Log --> Follower[Daemon follower] --> Services[Daemon services]
    Log --> Feed[Client event feed] --> Clients
    State -->|Imp snapshot| Feed
```

A cursor has `after`, the sequence number a client has read through, and can include `logId`, the
identity of that history. In an imp snapshot, impd sends current, visible imps as schema-valid
`ImpAdded` events with reason `snapshot`.

## Event writes

Append an imp row's event inside the transaction so a failed append rolls back the change. Signal
readers after commit. The signal tells readers to check SQLite, so one wake-up can cover several
commits. Register the wait before reading the log so a commit during the read still wakes the
reader. Read in sequence order, since timestamps need not increase with sequence numbers.

Use current rows for changes the feed does not record, such as updates to the last request time.
Checkpoint creation through artifact capture publishes its event after the artifact is ready, so the
checkpoint can exist before its event does. impd also logs observations such as governor decisions
and guest execs. When a standalone append fails, impd warns and lets the caller carry on. Operation
events use sequence numbers from the same log, so the imp events alone can have gaps even before
pruning.

## Daemon followers

impd starts one follower at the log head when it opens the database. A new subscriber joins the
follower at its current position, so it can get events already committed and still waiting to be
read. A listener that throws does not stop the others. If a read fails, the follower logs it and
tries again when signalled. If pruning overtakes the follower, impd logs the gap and resumes after
the prune mark without rebuilding the subscribers' views.

Read current state to initialise derived state, and use events to prompt another read. For example,
the proxy syncs listeners from current rows, and a service log reader can recheck the imp after a
timeout if it misses a change. Preserve the old host label in the internal event when it changes. On
a host label change, the proxy closes the imp's dedicated listeners and their connections before
syncing listeners, even if the imp moves back between syncs.

## Client visibility

impd skips events it cannot present or validate against the API schema, while daemon followers use
the stored form. Some fields, such as live RAM use, come from the time impd presents the event. Use
the logged imp record to decide visibility for imp changes. For events that carry an imp ID without
its record, impd looks for the imp in retained changes or current records. Match by ID so two imps
with the same name in different projects keep their own visibility. Events whose imp cannot be
identified are visible only to a host manager.

The RPCs `events.list` and `events.stream` require read access. For a page, impd uses the call's
time when checking visibility. A stream checks visibility as it reads and ends at credential expiry
or revocation. Dashboard streams also end on logout. `imp_event_list` applies the MCP guard as well
and preserves the page's cursor when it filters out events.

## Cursors and snapshots

impd prunes by age and row count. Resume at or above the prune mark, the highest sequence removed by
retention, and at or below the head, the latest sequence the log has reached. The head includes
pruned sequences, so it can still serve as a starting point when retention clears the log. Read the
mark and the page together so a concurrent prune cannot hide a gap.

Pass `logId` with `after` so impd can detect a different history even when the sequence is still in
range. The ID survives a normal restart. impd clears any existing log ID in exported copies so a
restore gets a fresh ID on open. Opening a database also replaces the ID if another connection left
a mark by writing to tracked imp or artifact tables.

With no `after`, impd sends an imp snapshot. An `after` past the head, below the prune mark, or
paired with a different `logId` gets `Reset` followed by a snapshot. A stream opened without `after`
omits `Reset` and `Position` for compatibility, so it closes if pruning overtakes its read position,
and reopening without `after` starts a fresh snapshot.

impd takes the head before reading current imps and resumes after that head. A change made during
the snapshot read can appear in both the snapshot and the replay, so apply imp records by ID and
tolerate repeats. The requested page size does not limit a snapshot page. For paged reads, use the
returned `after`, `logId` and `hasMore`, even when the page contains zero visible events.

When `Reset` arrives, discard the old cursor and view. On streams opened with `after`, `Position`
marks a completed snapshot or advances past filtered events. Save the stream cursor after processing
a logged event or receiving `Position`. Resuming from a snapshot row could skip the rest of that
snapshot after a disconnect.

After a gap, query current state for data outside the imp snapshot, such as checkpoints. The
dashboard invalidates its queries on `Reset` or a reconnect without a cursor. A snapshot cannot
recover lost history, so `impz explain` can report an unknown last boot after a reset. When
`impz events` reconnects, it opens a new stream without a cursor, so you can see another snapshot
and miss changes made between connections.
