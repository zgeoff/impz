# Durable operations

When impd runs a durable operation, it records the work in SQLite before it changes a VM, writes
storage, or calls a peer. A restarted impd uses that record to see how far the work got and which
resources it still owns. In interrupted forward work, a running step might have completed its
effect, so impd uses the step's restart rule to decide how to proceed. Reconciliation checks what
recovery leaves behind.

```mermaid
flowchart LR
    Q["Queued operation"] --> S["Committed step start"]
    S --> E["Effect handler"]
    E --> C["Committed step outcome"]
    C -->|"Continue after success"| S
    C -->|"Failed step"| U["Undo when needed"]
    S -.->|"Restart before the outcome commits"| R["Step restart rule"]
    E -.->|"Restart before the outcome commits"| R
    R -->|"Rerun"| E
    R -->|"Resolve as success or fail the step"| C
    R -->|"Unknown rule leaves step unresolved"| K["Unknown outcome"]
```

An external effect changes something outside the SQLite transaction. Use an undo record to pass any
information a step needs to clean up after a partial effect.

For the state that operations change, see [guest lifecycle](../guests/lifecycle.md) and
[artifact storage](../storage/artifacts.md). See [state events](./events.md) for how readers learn
about committed changes.

## Operation records

The runner commits the request, its ordered step records, and the queue event together, so recovery
can start work even if impd exits before the background run begins. Calls to run the same operation
on one runner share an active run. Keep stored parameters readable and preserve the names and
positions of steps in open operations across upgrades. When the runner looks up a step by its saved
position, it requires a matching name. It fails open operations of a missing kind with
`unknown_kind`.

For an unexpired retry key, the runner returns the existing operation for the same kind, target,
principal, and canonical parameters. It reports a conflict if an unexpired key is held by a
different request. The expiry window starts when the operation ends, and impd keeps the operation
record longer than the key. Use the key to retry submission.

## Step commits

Commit the step's start and its start writes together before calling its effect handler. When
recovery reruns a running step, it skips preparation, so recheck any prerequisite the effect still
depends on. For example, a wake checks the guest lease again before resuming the VM. If preparation
or its database write fails, the runner begins failure handling with the step still queued. A busy
database that prevents recording the start can leave the step queued for a later run.

Commit the effect handler's returned write and result with the step's success and event so a later
step sees that state. The runner can commit success with the next step's start when there is no
result, database write, or pending cancellation. If the next start fails in that combined
transaction, the runner saves the previous success separately so undo can find the effect that
already ran.

## Restart rules and undo

Give a step the `rerun` rule when it can repeat its effect against the state a crash leaves. Use
`fail` to abandon forward work and begin undo when recovery finds the step running. The rule also
applies between forward steps when the next step has the `fail` rule. A step with the `unknown` rule
can inspect durable evidence to choose whether to rerun, record success, or fail. A wake, for
example, checks the VM's phase before repeating a memory load. If an `unknown` step stays
unresolved, the runner ends the operation as `unknown` and runs neither later steps nor undo. Treat
that outcome as a terminal record of uncertainty.

Write the undo record before an effect can leave work for undo, including an effect that can land
after its call times out. On failure or cancellation, the runner works backwards through the steps
with undo handlers. The runner skips completed undos and picks succeeded steps or started steps with
undo records. When the runner records a failed success commit as a step failure, it marks the effect
as done so the step still qualifies for undo. Make undo safe to repeat because a crash can cut it
before impd records its completion. When undo throws, impd logs the error and leaves the operation
open for another run. Cancellation is a stored request and a signal to the active run, so an undo
can receive a signal that is already aborted.

## Reconciliation

Restore what recovery needs before replaying operations. impd restores the networking recovery needs
first and runs the artifact sealer during recovery because a resumed publish can wait for a seal.
impd applies the restart rules for moves that transfer artifact sets during the same scan. It starts
their work in the background once the move service is ready because they can wait on a peer. See
[moves](../storage/moves.md) for how the two hosts settle a transfer.

Run the startup VM sweep after the main recovery pass so it can account for the work recovery
finished. The sweep checks VM IDs saved by open operations, including those with unfinished undo,
before treating a process as an orphan. Before replay, impd keeps operation holds on artifacts only
for operations in the `running` state, which includes unfinished undo.

A reconciler checks current state on a timer or a trigger. For example, impd can commit an
artifact-set move ticket and crash before queuing the receive operation. A pass finds the ticket and
submits the operation with a key derived from the ticket so submissions sharing that unexpired key
converge. The runner serializes passes for a reconciler and coalesces triggers into one pending
pass. It backs off the timer after consecutive errors and saves the first outcome and changes of
outcome for status. After a restart, the runner can report the saved outcome, and it starts a fresh
schedule and error streak.
