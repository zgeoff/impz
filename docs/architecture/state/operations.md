# Durable operations

When impd runs a durable operation, it records the work in SQLite before it changes a VM, writes
storage, or calls a peer. A restarted impd uses that record to see how far the work got and which
resources it still owns. If impd stops during forward work, it follows the running step's restart
rule when it starts again because the step might have completed its effect. Reconciliation checks
what recovery leaves behind.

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

See [guest lifecycle](../guests/lifecycle.md) and [artifact storage](../storage/artifacts.md) for
the state that operations change. To learn how readers see committed changes, see
[state events](./events.md).

## Operation records

The runner commits the request, its ordered step records, and the queue event together so it can
recover the operation even if impd exits before the background run begins. If you ask one runner to
run an operation that is already running, the calls share the active run. Keep stored parameters
readable and preserve the names and positions of steps in open operations across upgrades. When the
runner looks up a step by its saved position, it requires a matching name. The runner leaves an open
operation as it is when this version of impd lacks its kind or one of its steps, so a version that
has them can finish it.

Reuse the retry key when you retry a submission. With an unexpired key, the runner returns the
existing operation if the kind, target, principal, and canonical parameters match. If they differ,
the runner reports a conflict. The expiry window starts when the operation ends, and impd keeps the
operation record longer than the key.

## Step commits

Commit the step's start and its start writes together before calling its effect handler. Recheck any
prerequisite the effect still depends on because the runner skips preparation when it reruns a
running step. For example, impd checks the guest lease again before resuming the VM during a wake.
If preparation or its database write fails, the runner begins failure handling with the step still
queued. If the database is too busy to record the start, the step can stay queued for a later run.

Commit the effect handler's returned write and result with the step's success and event so the
runner can use that state in later steps. The runner can commit success with the next step's start
when there is no result, database write, or pending cancellation. If the next start fails in that
transaction, the runner saves the previous success separately so it can find the completed effect
during undo.

## Restart rules and undo

Give a step the `rerun` rule when the runner can repeat its effect in the state left by a crash. Use
`fail` to abandon forward work and begin undo when recovery finds the step running. If recovery
resumes between forward steps and the next step has the `fail` rule, the runner begins undo. With
the `unknown` rule, use durable evidence to decide whether to rerun, record success, or fail. For
example, impd checks the VM's phase before repeating a memory load during a wake. If an `unknown`
step stays unresolved, the runner ends the operation as `unknown` and runs neither later steps nor
undo. Treat that outcome as a terminal record of uncertainty.

Write the undo record before an effect can leave work for undo, including an effect that can take
place after its call times out. On failure or cancellation, the runner works backwards through the
steps with undo handlers. The runner skips steps it has already undone. It picks steps that
succeeded or that have undo records. When the transaction that queues an operation already claims
something, queue the operation with the first step's undo record, so a cancel undoes the claim even
if no step has started. If the runner cannot commit a step's success and records the step as failed,
it marks the effect as done so the step still qualifies for undo. Make undo safe to repeat because
impd can crash before it records that undo is complete. When undo throws, impd logs the error and
leaves the operation open for another run.

Mark a step final when its effect can't be taken back, such as the swap of an imp's disk. The runner
reads a cancellation in the transaction that starts the final step, refuses one from then on, and
undoes nothing once the step has succeeded. A final step reports that its effect never happened, and
the runner then undoes the steps before it. When a final step or a step after it throws, the runner
tries it again, and leaves the operation open for the next run after three attempts.

The runner stores a cancellation request and signals the active run, so an undo handler can receive
a signal that has already been aborted.

## Stopping the runner

When impd stops, it stops the runner after the sleep pass, because each sleep is an operation of the
runner. It stops the runner before it closes the database, so no step writes to a closed database.
When a sleep is still running at impd's stop deadline, impd skips the runner's stop and leaves the
database open, so the sleep can record its end.

The runner's stop aborts the signal of each active run and waits for each run to settle. impd limits
that wait as it limits its other stop steps, so a step that ignores its signal can still end after
the stop. From the moment the stop begins, the runner starts no run, queues no operation and commits
no write, so such a step leaves the operation's records as they were. It logs no failure, because
its signal is aborted. The next start's recovery then applies the running step's
[restart rule](#restart-rules-and-undo).

Log a step's failure only when its signal isn't aborted. A cancel or a stop aborts the signal, and
neither is a failure of the step.

## Work outside the runner

impd runs its timers, the changes that wait for an imp's next wake, image builds and backup runs
outside the runner, because a restart costs them little. A timer starts again with impd. A waiting
change stays in the imp's row until a wake applies it. A backup run falls due again, and someone who
wants an image starts its build again. A restore from a backup also runs outside the runner, and
[running it again](../storage/backups.md#finishing-a-bulk-restore) finishes it.

## Reconciliation

Restore what recovery needs before replaying operations. impd restores the networking recovery needs
first and runs the artifact sealer during recovery because a resumed publish can wait for a seal.
During the same scan, impd applies the restart rules for moves that transfer artifact sets. Once the
move service is ready, impd starts the moves in the background because they can wait on a peer. See
[moves](../storage/moves.md) for how the two hosts settle a transfer.

Run the startup VM sweep after the main recovery pass to account for the work impd finished during
recovery. Before treating a process as an orphan, impd checks the VM IDs saved by open operations,
including those with unfinished undo. Before replay, impd keeps operation holds on artifacts only
for operations in the `running` state, which includes unfinished undo.

A reconciler checks current state on a timer or a trigger. For example, impd can commit an
artifact-set move ticket and crash before queuing the receive operation. During reconciliation, impd
finds the ticket and submits the operation with a key derived from the ticket. Submissions that
share the same unexpired key resolve to the same operation. The runner serializes passes for a
reconciler and coalesces triggers into one pending pass. The runner waits longer between passes
after consecutive errors. It saves the first outcome and each change in outcome so it can report the
status. After a restart, the runner can report the saved outcome. The runner starts a new schedule
and counts consecutive errors from zero.
