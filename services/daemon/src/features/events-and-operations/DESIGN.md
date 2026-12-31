# Events and operations

The feature reads the daemon's shared event log and operation journal. The input of a call names an
operation or a place in the log, so impd can check only the caller's scope before the handler runs.
The handler then checks the caller against the imp it finds. A cancel records that imp in its audit
row.

Events carry a numeric sequence and log ID. A snapshot gives the imps that the caller may see, and
the end of the log as a cursor. A stream or a page starts at a cursor. A cursor from another log or
before retained history receives a reset alone. An event shows an imp with the fields that other
parts add, so impd builds this feature from the list of all the others.

Legacy event reads project the legacy rows. The log can also carry core facts and durable work
records between those rows. Resume and retention use the shared sequence space, including the
sequences of records the API skips.

The [event and operation design](../../../../../docs/design/features/events-and-operations.md)
defines the procedures and their answers, and lists what is still open.
