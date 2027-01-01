# Events and operations

The feature reads the daemon's shared event log and operation journal. The input of a call names an
operation or a place in the log, so impd can check only the caller's scope before the handler runs.
The handler then checks the caller against the imp it finds. A cancel records that imp in its audit
row.

Events carry a numeric sequence and log ID. A snapshot gives the imps that the caller may see, and
the end of the log as a cursor. A stream or a page starts at a cursor. A cursor from another log or
before retained history receives a reset alone. An event shows an imp with the fields that other
parts add, so impd builds this feature from the list of all the others.

The API and the core read the same row of the log, one for each fact. A row with no form for the
API, such as an event of the core's own, counts towards the limit of a page, and a page can hold
fewer events than its limit. Its cursor moves past the row.

The [event and operation design](../../../../../docs/design/features/events-and-operations.md)
defines the procedures and their answers, and lists what is still open.
