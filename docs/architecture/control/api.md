# The API

impd's API is one typed contract, `packages/api`, which the daemon implements and every client
calls: the `impz` CLI, the `@impz/client` library on npm, the MCP server and the dashboard. Elysia
serves the HTTP app, and oRPC serves the contract's procedures under `/rpc`. A few routes sit beside
it, because they need a shape a procedure call does not have: two-way streams, an upload, the
dashboard's files, the MCP endpoint, and the routes a move's two hosts speak
([moves](../storage/moves.md)). [Auth](./auth.md) covers who may call what.

The contract package splits by role: the contract itself, the schemas its procedures are built from,
the wire protocols of the routes beside it, and the rules that impd and its clients both apply, such
as how scopes nest and which imps a pattern allows. A client derives its types from those schemas.

## Procedures

A control call, such as a create, a checkpoint or a token change, is an oRPC procedure. The contract
carries each procedure's input and output schemas and its typed errors, so the client's types and
the daemon's handlers come from one source, and an error a client switches on, such as `LEASED`,
`MOVING`, `RAM_BUDGET_EXCEEDED` or `CHECKPOINT_BUDGET_EXCEEDED`, is part of the contract. impd's
domain code throws its own error with that code, and the router turns it into the contract's error
in one place, so an error that a streamed call raises after it returned reaches the client in the
same shape as any other. A long call that could outlast a client's fetch timeout, such as an image
add or a build, has a streamed twin that yields progress events. Procedures take POST only, because
a GET is what a link or an image on any page can make a browser send. impd answers a GET on a
procedure's path with 404, even one that carries a valid token.

`imps.fork` takes `memory: true` to fork a running imp with its memory. An impd that reads the field
reports `memoryForks` in its system features, and an older one drops `memory` unread and copies the
disk, so a client checks the feature first. impd refuses it with `PRECONDITION_FAILED` while
`IMP_MEMORY_FORKS` is set to `false`, or when the jail or namespaces are off, and with `BAD_REQUEST`
when the call also names a checkpoint ([memory forks](../../design/vm-runtime.md#memory-forks)).

A checkpoint create that would pass the imp's checkpoint count or byte budget fails with
`CHECKPOINT_BUDGET_EXCEEDED` before anything is captured. Its data names the budget, the limit, what
the imp uses and what the create asked for. `DISK_FULL` is the error for a host disk with no room.

A client finds out what an impd can do from `system.features`, which returns impd's version and
feature flags and reads nothing else. `system.info` returns the same flags inside a full status
report, which measures the memory of every awake VM, so a client that only checks a feature calls
`system.features`. An impd older than `system.features` answers it with `NOT_FOUND`, and the client
then reads the flags from `system.info`.

The router checks the caller's access before it validates the input or runs the handler, and a
procedure whose metadata declares no access rule is refused ([auth](./auth.md#scopes)). Handlers
that list filter by the caller's imps. Every procedure's input refuses a field it does not define
with `BAD_REQUEST` that names the field. A client that sends a later impd's field, such as one that
narrows a credential, to an older impd gets that refusal, never a call that drops the field and
grants more. Outputs keep accepting fields a client does not know.

## Exec and tunnels

A command, a shell or a session needs a stream both ways, so it is a WebSocket rather than a
procedure. Each exec WebSocket becomes one exec stream to the agent
([the agent protocol](../guest/protocol.md)): impd forwards stdin, resizes and signals to the guest,
and output and the exit back. When too many bytes wait for the client, impd stops reading from the
agent, so a slow client slows the guest's process instead of growing impd's memory. If the socket
still drops a message, impd closes it rather than skip bytes, and a session client resumes from the
offset it has ([sessions](../guest/sessions.md#generations-boots-and-offsets)). impd pings to find a
client that vanished without a close, and lets it go.

A file copy runs a tool of the system drive in the guest as root, with acknowledged windows both
ways, so a large upload to a slow guest disk, or a large download to a slow client disk, grows
nobody's memory. A file copy needs `manage` scope on the imp, because its tool runs as root.

A tunnel WebSocket carries one TCP connection of `impz proxy` or one relay of a reverse forward
([ingress](../network/ingress.md#tunnels-and-reverse-forwards)). Neither end of a WebSocket can
pause its reads, so each side acknowledges the bytes it delivered onward and a sender keeps a
bounded window unacknowledged. impd closes a client that sends past the window, so it cannot grow
impd's memory. The close code differs for a clean end, for a reset such as a forced sleep, and for
impd stopping.

## Clients

- **The CLI** keeps the hosts it has logged in to, each with its token, and wraps the client
  library. It picks a host from its flags, the environment or the current saved host.
- **The client library** is the oRPC client of the contract, with the WebSocket helpers, for
  browsers, Bun and Node.
- **The MCP server** comes in two forms. `impz mcp` runs locally over stdio with the CLI's client,
  and its guard against mistakes is no security limit. impd's own `/mcp` endpoint is streamable
  HTTP, and runs each tool call through the same procedure handler in process, as the calling
  credential, so the access rules and the audit log cover it as they cover the CLI. A public MCP
  route, off by default, serves the same tools behind OAuth ([auth](./auth.md#oauth)).
- **The dashboard** is a React app impd serves under `/ui/`. It holds no token: it calls the API on
  impd's own origin with the session cookie ([auth](./auth.md#the-dashboard-session)), and gets exec
  tickets for its consoles.

## Events, audit and telemetry

The database layer writes each change to an imp or checkpoint row, with the reason its caller gives,
and appends an event row for it in the same transaction, and no other code writes imp or checkpoint
rows. The `events` table is impd's outbox, through `packages/durable`: each row has a `seq` that
SQLite never reuses, the time, the kind and the imp's record as the change left it. The governor's
decisions and the execs in an agent go into the same table. A row holds impd's own record of the
imp, and the event stream presents it in the contract's shape as it reads the row, so the live
fields of an `imp`, such as the RAM it uses, are those of the read.

After each commit, impd wakes the readers of the table through a signal in memory that carries no
event. Each reader then reads the rows past its own cursor, so no event data passes through memory
and the log keeps the event of a commit even when impd stops right after it. One follower inside
impd reads from the head at start. It feeds the telemetry, the disk usage refresh, the service log
follows, and the proxy's and the broker's resync when an imp comes or goes.

The event stream takes the head `seq` before it reads its snapshot of the caller's imps, so it
misses no write made between the two, then reads the table from that `seq` at its own pace, filtered
to those imps. A slow reader falls behind, and loses nothing until a prune passes it. A reader that
passes the `seq` and `logId` of its last event skips the snapshot and reads on from there, across
impd restarts. On such a stream, after a snapshot and after each read that held events the caller
may not see, impd sends a `Position` with the `seq` it read through, so a limited caller's cursor
moves past the events it is not shown. A stream opened without a cursor gets no `Position` and no
`Reset`, because a client built before the two kinds fails on an event kind it does not know.

The `logId` lives in the database. A copy that impd writes holds none, and impd clears it at the
open after an older impd wrote an imp or a checkpoint
([Durable work](../durable-work.md#the-event-log)). impd writes a new one each time it opens a
database without one, so a cursor from before a restore or a rollback does not match. A reconciler
prunes the oldest rows by age and by count. A cursor that a prune passed, or that carries another
log's ID or a `seq` past the head, gets `Reset` and a new snapshot. A stream opened without a cursor
knows no `Reset`, so impd ends it when a prune passes it, and the client takes the snapshot when it
reconnects. `events.list` reads the same way, one page per call.

impd writes one audit row per call that changes something, refused or not, and per exec, console,
SSH, tunnel and reverse-forward open: the procedure, who called, the imp, the outcome and the time,
never the input. The audit table is bounded, and its oldest rows go. The broker keeps an audit of
its own, of each request it sent with a credential and each it refused.

Telemetry is OpenTelemetry, loaded only when the owner names an OTLP endpoint. It exports lifecycle
transition counts and durations, governor decisions, RAM, disk, CPU and network use, and spans for
each boot, wake, sleep and restore with a child span per step, all read from the event log and the
resource sampler. Metric attributes stay in a closed set, so no imp name multiplies their series.

impd writes its log through LogTape to stdout, which the container runtime collects. Each line
starts with its level and its category, `impd` plus the area that wrote it, and carries `imp=<name>`
when it concerns one imp. An operation under an imp's lifecycle lock tags every line it writes with
that imp, awaited work included, because the lock runs it inside a log context. Each call site names
its area and its level, so impd never reads either from a line's text, and an imp whose name matches
an area still logs under its own name. The e2e harness and the bootstrap script match lines in this
form:

```text
INFO impd.imps imp=web asleep in 120ms
```
