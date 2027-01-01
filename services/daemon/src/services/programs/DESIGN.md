# Running programs in a guest

Commands and SSH use Programs to open streams. Each call names an imp by its ID and brings the check
of its caller, and Programs answers with a stream or a refusal. The composition root passes in the
functions that open a guest and take the imp's turn, and it registers the broker setup and the
Sessions listener. Programs owns the open and the guest use until the stream closes or ends. It
reaches the guest agent through the functions in
[`build-program-drivers.ts`](../../impd/programs/build-program-drivers.ts), and imports only types
from the agent client.

## Starts

Programs counts a use before a wake or wait. An ordinary start can run alongside another program.
Caller variables take precedence over setup variables. If optional setup throws, Programs logs the
failure and uses the caller's environment.

A start that requires setup holds the imp's turn through setup and stream open. Programs checks that
the VM still matches the setup before sending the start. Setup and the subsequent open each have ten
seconds. A required start refuses a missing setup or a caller variable that replaces a setup
variable. Once the stream is open, Programs releases the turn and keeps the guest use.

## Sessions

A required attach leaves a sleeping guest asleep. Programs checks the live session against its
recorded generation before opening a viewer. A required start also checks a session it would reuse,
and records a newly prepared generation before releasing the turn. The Sessions listener hears of a
new session as soon as its stream opens, so a session whose record fails to store still has its log.

[`create-prepared-sessions.ts`](./create-prepared-sessions.ts) keeps the records in the
`prepared_sessions` table. A row stays with its imp, so a copy of the imp has none and its guest
must be set up again. Each new record drops the rows of the sessions that the guest no longer lists.

A guest that supports checked attach compares the generation before handing over the viewer. Older
supported guests use the legacy attach path. The
[agent client](../../vm/agent-client/open-checked-attach.ts) picks the path, checks the generation
that the stream returns and closes a mismatch. Cold-boot history accompanies session output offsets
and agent replies for a missing session when recovery metadata is available.

See the [Programs redesign](../../../../../docs/design/services/programs.md) for the service
contract and the [daemon wiring](../../impd/create-parts.ts) for the registered dependencies.
