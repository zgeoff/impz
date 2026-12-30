# Running programs in a guest

Commands and SSH use Programs to open streams. The composition root supplies guest admission and
turns and registers the broker setup and the Sessions listener. Programs owns the open and the guest
use until the stream closes or ends.

## Starts

Programs counts a use before a wake or wait. Once it has a guest, it keeps the target tied to the
imp ID. An ordinary start can run alongside another program. Caller variables take precedence over
setup variables. If optional setup throws, Programs logs the failure and uses the caller's
environment.

A start that requires setup holds the imp's turn through setup and stream open. Programs checks that
the VM still matches the setup before sending the start. Setup and the subsequent open each have ten
seconds. A required start refuses a missing setup or a caller variable that replaces a setup
variable. Once the stream is open, Programs releases the turn and keeps the guest use.

## Sessions

A required attach leaves a sleeping guest asleep. Programs checks the live session against its
recorded generation before opening a viewer. A required start also checks a session it would reuse,
and records a newly prepared generation before releasing the turn. Programs reads and writes the
existing [`broker_sessions` table](../../platform/db/write-broker-session.ts). The plan schedules
the migration to `prepared_sessions` in
[step 15.8](../../../../../docs/design/plan.md#15-access-grants-and-the-network).

A guest that supports checked attach compares the generation before handing over the viewer. Older
supported guests use the legacy attach path. Programs checks the generation returned by the stream
and closes a mismatch. Cold-boot history accompanies session output offsets and agent replies for a
missing session when recovery metadata is available.

See the [Programs redesign](../../../../../docs/design/services/programs.md) for the service
contract and the [daemon wiring](../../impd/create-parts.ts) for the registered dependencies.
