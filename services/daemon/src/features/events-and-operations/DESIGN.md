# Events and operations

The feature reads the daemon's shared event log and operation journal. The input of a call names an
operation or a place in the log, so impd can check only the caller's scope before the handler runs.
The handler then checks the caller against the imp it finds. A cancel records that imp in its audit
row.

Events carry a numeric sequence and log ID. A stream can begin with a snapshot or resume from a
cursor. A cursor from another log or before retained history receives a reset. A reset on a read
with a cursor includes the current snapshot. An event shows an imp with the fields that other parts
add, so impd builds this feature from the list of all the others.

Legacy event reads project the legacy rows. The log can also carry core facts and durable work
records between those rows. Resume and retention use the shared sequence space, including the
sequences of records the API skips.

The [early folder move](../../../../../docs/design/plan.md#folders-that-move-early) preserves the
published contracts and stored formats. The
[event and operation design](../../../../../docs/design/features/events-and-operations.md) defines
the later procedure and response changes.
