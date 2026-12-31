# Imp events

When impd logs a change to an imp row, it stores the change and its event in the same SQLite
transaction. Daemon services share a read position. Clients can resume from their own valid cursors
after impd restarts. The log keeps a limited history, so a client that loses its place rebuilds its
view from current state.

```mermaid
flowchart LR
    Write[Committed change with an imp event] --> Log[Event log]
    Write --> State[Current state]
    Log --> Follower[Daemon follower] --> Services[Daemon services]
    Log --> Feed[Client event feed] --> Clients
    State -->|Imp snapshot| Feed
```

A cursor has `after`, the sequence number a client has read through. It can also include `logId`,
which identifies the log history. An imp snapshot holds the current, visible imps and the cursor to
read on from.

See [reading events](../../guides/operations.md#follow-and-resume-events),
[how impd checks access](../access/authorization.md), and
[how impd records and resumes operations](./operations.md).

## Event writes

Append an imp row's event inside the transaction so a failed append rolls back the change. Signal
readers after commit. Readers check SQLite when signalled, so one wake-up can cover several commits.
Register the wait before reading the log so a commit during the read still wakes the reader. Read in
sequence order, since timestamps need not increase with sequence numbers.

Use current rows for changes the feed does not record, such as updates to the last request time.
When impd creates a checkpoint through artifact capture, it publishes the event after the artifact
is ready, so the checkpoint can exist before its event does. impd also logs observations such as
governor decisions and guest execs. When a standalone append fails, impd logs a warning and the
caller carries on. Operation events use sequence numbers from the same log, so the imp events alone
can have gaps even before pruning.

## Daemon followers

impd starts one follower at the log head when it opens the database. New subscribers start at the
follower's current position and can receive committed events that the follower has yet to read. If a
listener throws, the other listeners keep running. If a read fails, the follower logs it and tries
again when signalled. If pruning overtakes the follower, impd logs the gap and resumes after the
prune mark without rebuilding the subscribers' views.

Read current state to initialise derived state, and use events to prompt another read. For example,
the proxy syncs listeners from current rows, and a service log reader can recheck the imp after a
timeout if it misses a change. When the host label changes, preserve the old label in the internal
event. On a host label change, the proxy closes the imp's dedicated listeners and their connections
before syncing listeners, even if the imp moves back between syncs.

## Client visibility

Daemon followers read events as stored. For the client feed, impd skips events it cannot present or
validate against the API schema. When impd presents an event, it uses current values for some
fields, such as live RAM use.

Decide visibility from the imp records in the event, never from the imp's current row. When a change
touches a field that decides who may see the imp, such as its project, labels or claim, impd stores
the imp from before and from after the change, and judges both. When an imp leaves a caller's sight,
the caller gets `ImpRemoved` with only the logged record, as the caller last could see it. When one
comes into sight, the caller gets `ImpAdded` with the reason `appeared`. Any other event is judged
by the one imp record in it, and an event with none is visible only to a host manager.

The RPCs `events.snapshot`, `events.list` and `events.stream` require read access. For a snapshot or
a page, impd uses the call's time when checking visibility. For a stream, impd checks visibility as
it reads and ends the stream when the credential expires or is revoked. Dashboard streams also end
on logout.

## Cursors and snapshots

impd prunes by age and row count. Resume at or above the prune mark, the highest sequence removed by
retention, and at or below the head, the latest sequence the log has reached. You can resume at the
head even when retention clears the log, because the head includes pruned sequences. Read the mark
and the page together so a concurrent prune cannot hide a gap.

Pass `logId` with `after` so impd can detect a different history even when the sequence is still in
range. The ID survives a normal restart. impd clears any existing log ID in exported copies so it
can assign a fresh ID when it opens a restored copy. When impd opens a database, it also replaces
the ID if another connection left a mark by writing to tracked imp or artifact tables.

To start, call `events.snapshot`, and pass its `position` to `events.stream` or `events.list`. impd
takes that position, the head, before reading the imps. A change made during the snapshot read can
appear in both the snapshot and the events after it, so apply imp records by ID and tolerate
repeats.

If you pass an `after` past the head, below the prune mark, or paired with a different `logId`, impd
answers with `Reset`. A stream sends `Reset` and ends. It does the same when pruning overtakes its
read position. A page holds `Reset` as its one event. When you get `Reset`, discard the old cursor
and view, and start again from a new snapshot.

On a stream, `Position` advances past filtered events. Save the stream cursor after processing a
logged event or receiving `Position`. For paged reads, use the returned `after`, `logId` and
`hasMore`, even when the page contains zero visible events.

After a gap, query current state for data outside the imp snapshot, such as checkpoints. The
dashboard invalidates its queries whenever it takes another snapshot. After a reset, `impz explain`
can report an unknown last boot because a snapshot cannot recover lost history. When `impz events`
reconnects, it takes a new snapshot, so you can miss changes between connections.
