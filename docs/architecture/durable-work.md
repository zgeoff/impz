# Durable work

Some work changes something outside the database, such as a VM, a disk or a file. When the process
stops halfway, that work must finish or unwind after the restart. When nobody can tell what a step
did, the work must stop and wait for a check. The durable work package gives a program an event log
that numbers each change, operations that resume or undo their steps after a restart, and
reconcilers that check the system on a timer and start operations. The package knows nothing of
impd, the daemon that uses it, or of impd's records, such as an imp (a VM) or a checkpoint: the
program that uses the package defines each kind of operation, event and reconciler, and owns the
SQLite database.

See [the overview](./overview.md) for where the package sits among the others, and for the import
rule that keeps it free of imp code.

## One transaction for a change and its record

The package never opens a transaction of its own. The operation runner and the reconciler runner
commit through the `withTransaction` function the program gives them, and every other write takes
the program's transaction or connection as an argument. A function that makes several writes, such
as a prune, takes only a transaction, so the type check fails a call on a plain connection. A
function that makes one write, such as an event append, also accepts a plain connection, so the type
check misses a call outside the transaction. The program must pass it the transaction of the change
the event describes. The change and its event then commit together, or neither commits. A program
that commits a change in one transaction and its event in another can lose the event in a crash, and
a reader then never learns of the change.

## The event log

Each event gets a sequence number from SQLite's `AUTOINCREMENT`, which never reuses a number, even
after the rows above it are removed. A reader keeps the sequence number of the last event it saw and
asks for the events after it. A reader that disconnects therefore misses nothing that is still in
the table.

The event log runs no timer, so the program calls the event prune itself. The prune keeps the events
younger than `EVENT_MAX_AGE_MS`, but at most the newest `EVENT_MAX_ROWS`, and saves the highest
sequence number it removed as the prune mark. When a reader asks for the events after a number below
the mark, it gets a reset in place of events, because some events it has not seen are gone. The
reset carries the prune mark. The reader then reads the current state from the program's own rows,
and asks for the events after the mark. Some of those events may already show in the state it read,
so applying an event a second time must do a reader no harm.

The first migration gives each database a random log ID. A reader keeps the log ID beside its
sequence number, and drops the sequence number when the log ID it reads differs. The program gives
the log a new ID after a restore, and after a write that no event describes to the tables its events
describe, such as another program's write or a migration, so that its readers start again from the
program's own rows.

A program copies its database file for a backup, such as impd's database copy, and an operator may
later restore that copy in place of the file. A plain copy keeps the log ID of the original, so the
restored file would give new events numbers a reader has already seen, and the reader would skip
those events. The program prevents this:

1. It calls `removeLogID` on each copy it makes, which clears the copy's log ID.
2. It calls `writeNewLogID` each time it opens the file, which gives a file with no log ID a new
   random one.

An operator who rolls the program back to an older release runs that release on the same file, and a
release from before the event log changes the tables with no event. A reader would never learn of
those changes. Each time the program opens the file, it calls these, in order:

1. `createOutsideWriteTriggers`, with the tables its events describe. It adds the
   `event_log_outside_writes` table and two kinds of trigger:
   - database triggers that, on each insert, update or delete in the described tables, put the
     table's one mark row in place when it is not there yet;
   - a temporary trigger, on the program's own connection only, that runs before each insert of a
     mark row and skips that insert with `RAISE(IGNORE)`.
2. `removeLogIDAfterOutsideWrites`, which clears the log ID when a mark row exists, and removes the
   mark.
3. `writeNewLogID`.

The program's own writes, made on its connection after step 1, leave no mark. Another release's
connection has no temporary trigger, so its writes leave one, and the program's next open gives the
log a new ID. That release keeps the log ID it reads while it runs, so a release that serves events
itself serves a stable ID. A migration that changes the described tables leaves a mark too, because
the program's migrations run before step 1 adds the temporary trigger, and they append no events.
`createOutsideWriteTriggers` adds its table and triggers without a migration, because an older
release refuses a database with a migration it does not know. impd passes `imps` and `checkpoints`.

## Operations

The program defines each kind of operation as steps that run in a fixed order, such as the steps of
a build. It starts an operation with params, a target and a principal: the target is the ID of the
thing the operation changes, and the principal is the ID of the caller that asked for it. The
operation runner runs the steps and writes the state of the operation and of each step, so a process
that starts after a crash reads which step was running.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled
  running --> succeeded
  running --> failed
  running --> cancelled
  running --> unknown
```

Each step runs its effect outside the database. The runner then commits the step's success, any
change the step returns for the program's own rows, and its event, in one transaction. A crash
before that commit leaves the step's effect done or half done.

Each commit waits for an fsync, so the runner puts these writes in one transaction:

- the operation's move to `running` and the start of its first step;
- a step's success and the start of the next step;
- the last step's success and the operation's end.

Every other write is a commit of its own: an undo record, an undo's completion, a failure, a cancel
and the commits of `recover`. An undo record commits before the effect that it describes, so that an
undo finds it after a cut. When a cancel is pending, or the step returned a result or a write that
the next `start` could read, the step's success commits alone, and the next pass starts the next
step or ends the operation.

When a step's success and the next step's start commit together, a crash never lands between them.
The restart finds the next step `running`, with an effect that may never have run, and that step's
restart rule decides what happens: `rerun` runs the effect, `fail` fails the operation, and
`unknown` calls `resolve`, which must answer right for an effect that never ran.

A `queued` step after a `succeeded` one remains when the success committed alone. A pending cancel
then ends the operation `cancelled`, and a next step whose `start` threw ends it `failed`. After a
step that returned a result or a write, a busy database at the shared commit, or a `resolve` that
succeeded a step, the next pass or `recover` starts the next step. The exception is a next step with
the `fail` rule when an earlier step ran: the operation then fails before that step starts, and the
undos run.

At startup the program calls the runner's `recover`, which resumes each operation that had not
ended, queued ones included. impd calls it once at startup, before its reconcile of imps, so an
operation resumes before the reconcile reads the imps. `recover` logs a warning for each of these
operations, with its ID, kind and recovery move, so you can tell from the log that the last process
stopped before the operation ended. For a step that was running, the runner follows the restart rule
of the step:

| Rule      | Use it for a step that…                                                         | After a restart                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rerun`   | gives the same result when it runs twice                                        | the step runs again, and the operation goes on                                                                                                             |
| `fail`    | can't run twice, or can't run in a process that did not run the steps before it | the operation fails with the error code `interrupted`, and the undos run                                                                                   |
| `unknown` | has an effect that can't run twice blind, such as a command inside a VM         | with no `resolve`, the operation ends `unknown`; the runner never reruns the step or runs an undo. With `resolve`, the runner acts on its answer, as below |

An `unknown` step may give `resolve`, which inspects the effect after a restart. The runner calls it
with the operation's ID, target, params and the step's undo record. A step with another rule cannot
give `resolve`, and `defineOperation` throws when it does. The runner acts on the answer:

| Answer      | After a restart                                                                    |
| ----------- | ---------------------------------------------------------------------------------- |
| `rerun`     | the step runs again, and the operation goes on                                     |
| `succeeded` | the step succeeds with no result, and the operation goes on with its next step     |
| `fail`      | the step fails with the error code `interrupted`, and the undos run, as for `fail` |

When `resolve` throws, the runner logs the error and the operation ends `unknown`, as for a step
with no `resolve`.

An operation that ends `unknown` needs a check from outside the runner, such as a reconciler of the
program, to find what the step did.

impd defines its operations in the VM runtime, which shares each definition object with the runner,
because the runner refuses to start an operation it was not built with. Three of them are the boot,
the wake and the sleep of a VM ([the VM runtime](./lifecycle/lifecycle.md#the-vm-runtime)). A wake
uses both transaction hooks of a step: its `resume` step's `start` marks the sleep memory as spent,
and the write of its `waitForGuest` step sets the imp's row to `running`, so a restart never leaves
a guest that neither a row nor an open operation holds
([the wake](./lifecycle/sleep-and-wake.md#the-wake-as-an-operation)). An imp's sleep marks the imp
`sleeping` in the write of its `commitMemory` step, which puts the snapshot in place, so no restart
leaves an imp that sleeps with no snapshot, or a snapshot with an imp that still runs; a sleep that
only writes a snapshot, such as the watchdog's, commits no row; its steps use the `rerun` rule where
a step can run again and the `fail` rule for the memory write
([the sleep](./lifecycle/sleep-and-wake.md#the-sleep-as-an-operation)). impd's event log reader
skips the events of operations, because they are no imp events. The pruner reconciler removes the
operations that ended before the retention cutoff, in the same transaction as its event prune.

A step may give a `start` function that returns a write on the program's own rows. The runner calls
`start` just before the step first runs, and commits the write in the same transaction that moves
the step from `queued` to `running`. That transaction also commits the previous step's success or
the operation's start, except in the cases above where the success commits alone. The write commits
at most once, but `start` itself runs again when the program stops after `start` returns and before
that transaction commits, so make `start` safe to call twice. Use it for a change that must stand or
fall with the step's start, such as giving up the memory a step is about to replace: a crash never
leaves the write without the `running` row, or the `running` row without the write. When `start`
throws, the runner commits no start: the previous step's success or the operation's start commits
alone, the step stays `queued`, and the operation fails with that error. When the write throws, the
transaction rolls back, and the runner does the same. A database error on that transaction, such as
a busy database, does not fail the step: the run stops, the step stays `queued`, and the next run
calls `start` again. When the operation is cancelled while `start` is pending, the runner commits no
start, and ends the operation cancelled with the step `queued`. A step already `running` at a
restart never runs `start` again, because its write is committed.

After a restart, a program finds the operations still open with `readOpenOperations`. It returns
every operation that is queued or running, an operation that is undoing included, with its kind,
target, params, current step, the state of each step and each step's undo record. Pass a kind to
list the open operations of one kind. `readOperationsOfKind` lists the operations of a kind in any
state, the ended ones included, until the pruner removes them. Read it in the program's reconcile to
find what a stopped operation still holds.

A step may write an undo record before its effect, such as the name of the file it is about to
create. The undo then finds what to remove even when the process stopped halfway through the step. A
step that stopped halfway with no undo record gets no undo. When a `fail` step's undo must run after
a restart, write the step's undo record before its effect.

The runner runs the undos in these cases:

- a step fails;
- the operation is cancelled;
- a `fail` step was running at a restart.

It undoes these steps, the last step first:

- each step that succeeded;
- each step that wrote an undo record;
- each step whose effect finished but whose success the runner could not commit.

The runner marks each undo done in its own commit. A crash before that commit makes the undo run
again after the restart, so an undo must be safe to run twice. When an undo throws, the runner logs
a warning and returns, and the operation stays `running` with its undos unfinished. The program's
next call of the runner's `run` for that operation, or its `recover` at the next start, tries the
undo again. The operation ends `failed` or `cancelled` only when every undo has run.

The runner saves a cancel request on the operation row first, so the request survives a restart. The
runner then aborts the signal it passed to the running step. When the step returns, the undo runs
and the operation ends `cancelled`. A queued operation ends `cancelled` with no step run.

The program may give an operation a retry key, so a caller that sends the same request twice gets
one operation. When a request carries a key that an operation holds, the package returns that
operation if the kind, params, target and principal match, and a conflict if any of them differs.
The package compares the params in a canonical form, so the order of their keys makes no difference.
A key stays taken for `RETRY_KEY_KEEP_MS` after its operation ends. The program calls the operation
prune, which removes an operation `OPERATION_KEEP_MS` after it ends. The key expires first, so a
retry never meets a key whose operation is gone. No check keeps that order: keep `RETRY_KEY_KEEP_MS`
the shorter when you change either.

`waitForChange` takes a change signal, from `createChangeSignal`, a read and a check. It reads, and
returns when the check passes; otherwise it waits for the next signal and reads again. The signal
carries no data. `waitForChange` subscribes to the next signal before it reads, so a commit that
lands between its read and its wait still wakes it. The runner calls `notify` on its signal after
each commit of its own, so a wait on an operation needs nothing more. A program that waits on its
own rows must call `notify` after each commit that changes them.

## Reconcilers

The program defines a reconciler to check the system on an interval. Each pass decides what should
change, and returns an outcome of `changed` or `unchanged` with a summary. The reconciler never
changes a VM, a disk or a file itself. Each pass gets a function from the reconciler runner that
starts an operation, so the change gets steps, a record and an undo.

The reconciler runner never runs two passes of one reconciler at the same time. Passes of different
reconcilers run independently. When the program calls the runner's `trigger` for a reconciler, a
pass runs now, unless one is running. Triggers that arrive during a pass run one more pass after it,
however many arrive. A pass that throws counts as an error. After n errors in a row, the next pass
waits up to the interval × 2ⁿ, and never more than 10 × the interval. The runner picks a random wait
between half and all of that limit, so reconcilers that fail together don't retry together.

The runner keeps the last result of each reconciler in memory, and returns it from its `list`
method. It writes the result to the `reconcilers` table only when the outcome differs from the saved
one, so a reconciler that runs several times a second and finds nothing to do writes nothing. A new
summary with the same outcome therefore stays in memory only. The runner reads the saved results
when it starts, so a restart doesn't write an outcome that is already saved. When it stops, the
runner aborts the signal of each running pass and waits for the pass to end.

## Where the state lives

The program adds the package's migrations to its own migrator. The migration names start with
`durable_`, so they never clash with the program's names.

| Table                      | Owns                                                                    |
| -------------------------- | ----------------------------------------------------------------------- |
| `events`                   | one row per event, with its sequence number                             |
| `event_log`                | one row: the log ID and the prune mark                                  |
| `event_log_outside_writes` | one row, or none: the mark of a write that no event describes           |
| `operations`               | one row per operation: its state, its params, its retry key and its end |
| `operation_steps`          | one row per step: its state, its undo record and when it was undone     |
| `reconcilers`              | one row per reconciler: its last saved outcome and summary              |
