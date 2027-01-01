# How each change of an imp's life finishes after a crash

Each change of an imp's life is one stored operation, and the core alone starts it: a create, a
wake, a sleep, a stop, a checkpoint restore, a disk growth and a removal. After a kill it finishes,
undoes itself, or stays open and says why.

The library of stored work is `libs/durable`.

```mermaid
flowchart LR
  ask["held.restore()"] --> hooks["ask beforeStop"]
  hooks --> store["store the work"]
  store --> steps["steps with an undo"]
  steps --> final["one final step"]
  final --> after["steps that only go on"]
  after --> done["the row says so"]
  steps -->|"failed or cancelled"| undo["undo, last step first"]
```

## What stored work gains

```ts
// a step of "vm.wake": its "start" commits with the start of the step
const resume: OperationStep<WakeContext, ImpFact> = {
  onRestart: 'unknown',
  // null when a run before a kill has spent it
  start: async (context) =>
    (await context.isMemorySpent())
      ? null
      : { kind: 'memory-spent', memory: context.params.memory },
  resolve: async (context) => ((await context.readPhase()) === 'gone' ? 'fail' : 'rerun'),
  run: async (context) => {
    await context.resumeGuest();

    return { write: null };
  },
  undo: (context) => context.endWake(),
};
```

The type is [`OperationStep`](../contract/core/inside/operation-step.ts). A step keeps all that it
has today: the stored parameters, undo records that commit before the effect they describe, one of
three restart rules (`rerun`, `fail`, or `unknown` with a `resolve`), and a write that commits with
its start. Two kinds are new. A `final` step answers `done`, `failed`, `unchanged` or `unsettled`.
An `after` step has no undo.

The library knows nothing of imps, so each of these writes has a type of the caller's. The core
turns a fact into the write with [one function](./the-imp.md#the-status-of-an-imp).

1. **A final step reads the cancel in the transaction that starts it.** One of the two commits
   first. If the cancel does, the work is undone. If the step does, the cancel is refused with
   `TOO_LATE`.
2. **Nothing is undone once a final step is done.** The work has succeeded, whatever the steps after
   it find.
3. **`unchanged` undoes the work. `unsettled` leaves it open,** and the same step runs again.
   `failed` commits its write and ends the work as failed, with no undo and no later step.
4. **An undo starts with the step that was cut,** and not with the one before it.
5. **A step after the final one, an unsettled one and an undo run again** when they throw: three
   times, a second apart. Then the work is parked.
6. **Work that this impd doesn't know is parked.** It never ends by itself as failed. A new
   function, [`decideRecovery`](../contract/core/inside/operation-step.ts), parks a stored kind that
   is unknown, and one whose list of steps differs in any way from the stored list: a step more, a
   step less, or two that changed places.
7. **A child ends before its parent goes on.** A boot inside a restore is stored work of its own,
   and recovery runs it first. Work on different imps recovers side by side.

A step that has a fact commits by itself, and so does the start of a final step. An added commit may
add at most 5 ms to the median wake or create. The builder measures one before the first kind moves
over. If it costs more, the step's end and the next start share a commit, as they do when a step has
no fact.

## The kinds of work

| Kind            | Steps, with the final one in bold  | Cut before the final step ends                                        | Fails                                     |
| --------------- | ---------------------------------- | --------------------------------------------------------------------- | ----------------------------------------- |
| `imp.new`       | disk, boot, **finish**             | copies the disk again, boots                                          | see below                                 |
| `imp.stop`      | **stop**                           | stops again                                                           | `error`, with the VM named                |
| `imp.restart`   | **stop**, boot                     | goes on                                                               | `error`, and says why                     |
| `imp.restore`   | stage, halt, **swap**, boot, clear | goes on                                                               | see below                                 |
| `imp.grow`      | **grow**, fit                      | grows again to the same size, then tries to fit the file system to it | the guest's part waits for the next start |
| `imp.remove`    | **stop**, network, disk, row       | goes on until the row is gone                                         | parked                                    |
| `files.capture` | stage, **commit**                  | a cut `stage` is undone; a cut `commit` is finished                   | the guest runs on, and no files stay      |

Each other kind that impd keeps has the steps that it has today:

| Kind                  | Steps                                                                            | After a kill                                                            |
| --------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `vm.boot`             | launch, configureBoot, resume, waitForGuest                                      | the VM is stopped, and the work above it decides                        |
| `vm.wake`             | launch, loadMemory, resume, waitForGuest                                         | goes on from its step; a failure boots cold, or leaves the imp asleep   |
| `vm.claim-wake`       | the same, then claimGuest                                                        | the same; for memory that another imp wrote                             |
| `vm.template-restore` | the same as `vm.claim-wake`                                                      | undone at any step, or parked when the undo fails; the caller decides   |
| `vm.sleep`            | checkMemory, copyMemoryBase, pause, writeMemory, stop, commitMemory, removeGroup | before the memory is whole, the guest resumes; after it, the sleep ends |

`imp.create`, `vm.fork-memory`, `artifact-create`, `artifact-publish`, `artifact-fetch`,
`move-start` and `move-receive` each go with the piece that replaces them.
[An upgrade refuses](../route.md#work-that-is-still-open) while one of them is open, so impd keeps
none of their steps.

- The core takes the imp's turn for the work, and gives it back when the work ends or is parked.
- A kind's list of steps never changes once it has shipped. A new list is a new kind.
- The core records the lease and makes its device ahead of every `beforeStart` and of the stored
  work. For memory that another imp wrote, `claimGuest` gives the guest its identity and opens the
  network after it.
- A capture is stored work too, and changes no state of the imp. A guest that a kill left paused
  goes on. [Saved files](./files-and-checkpoints.md) says what a cut one leaves.
- A caller may get the ID of the work as soon as it is stored: see
  [the public API](./public-api.md#which-calls-answer-when).

**Saved memory is used once.** A guest may write to its disk as soon as it runs, and old memory over
a newer disk corrupts it. Two marks prevent that:

- The commit that starts `resume` writes `memory-spent` on the imp's row, before the guest runs.
- Before the guest runs, the core also puts an empty file beside the memory file, named as it with
  `.used` at the end, through `DiskDriver.markMemoryUsed`. The row could come from an older copy of
  the database, and the file can't. Every wake looks for the file first and boots cold when it finds
  it.

An undone wake whose guest never ran stops the VM, takes both marks back and leaves the imp asleep.
When the VM is gone after `resume` began, nobody knows what the guest wrote, so the imp ends
stopped, as a guest that died does, and the next start is a cold one.

**A create** ends in `finish`, which reads how the boot ended. A guest that didn't come up leaves
the imp in `error`, for someone to look into, and the operation ends as failed with `START_FAILED`.
Until [step 17](../route.md#new-code-beside-old-code), it ends with the boot's own code instead. A
cancel, a broken disk, or a refusal before the boot, by host memory or by a `beforeStart`, undoes
the work, and no imp is left. A create can be cancelled until `finish` starts. The boot writes its
own fact, so `finish` writes one only for an imp that is made stopped or asleep.

**A start** returns at once when the imp runs. It wakes a sleeping imp, and boots any other cold.
When the memory doesn't load, the same call boots cold and records why. The saved memory goes only
when the fresh boot has its host memory. A refusal for memory leaves the imp as it was.

**A removal** needs no undo, and takes an imp in any state. It waits for the turn, and cancels
nothing: cancel a create first to end it sooner. The network's lease keeps the slot until every
feature's `afterSlotFreed` has returned, so the removal doesn't wait for them. The row goes last,
with every row that is about the imp. Its [checkpoints](./files-and-checkpoints.md) stay while
somebody holds them.

**A VM that won't die** stays named on the row, and the imp is in `error`. No VM starts beside it:
`start`, `restore`, `capture` and `resize` answer `VM_ALIVE`. The stop that found it ends as
`failed`, and `held.stop` answers `VM_ALIVE` too. Stop or remove the imp to try again. When it is
the VM of a start that is being undone, no row names it yet. The undo throws, and the work is parked
with its memory charge.

**A fault in the host's kernel** can kill a VM, and the next one too. When the core records the end
of a VM, it asks `HostDriver.readKernelFault()` first. On a fault, the core records
[the hold](./the-imp.md#the-status-of-an-imp) and any known host boot ID in the same commit. It
checks every time it finds a VM gone, including at startup. A fault that names no VM counts only for
one that the core didn't stop. While the hold lasts, the core refuses starts with
`HOST_NEEDS_REBOOT`.

### Disk growth

After the reserve check, the core stores the measured size before growth and the target, both in
bytes. Each attempt uses those same sizes. `grow` reads the disk size back even after a driver
error.

- At or above the target, `grow` commits the measured size and marks the file system for growth,
  even if the reserve has since filled.
- Only a size below target that matches the original measurement gives `unchanged`. A missing disk
  gives `failed` and leaves the imp in `error`.
- If the size changed but fell short of the target, or the outcome is uncertain, `grow` returns
  `unsettled`. Keep the original measurement, target and row for the retry. Never shrink the disk.

Under the imp's turn, `fit` uses the committed size. It records
[`disk-fitted`](./the-imp.md#the-status-of-an-imp) only when the guest or host confirms the fit.

- If the running guest cannot grow its file system, `fit` finishes with the error as its result. The
  [caller](../features/imps-api.md#the-calls) gets the error without a retry. Growth stays pending.
- A sleeping imp keeps its memory. The guest tries to grow its file system on wake.
- In `stopped` or `error`, the host must first confirm that no VM owns the disk. It tries only if
  the file system is clean and the features are readable and exclude `needs_recovery`. A skipped or
  failed attempt leaves growth pending for boot.

At [startup](./start-and-stop.md#start), the core skips disk measurement for imps with open or
parked work and for staged receivers. To recover a resize, the core checks the disk and its VM under
the imp's turn. A read error alone cannot establish that the disk is missing. The host never fits a
disk whose ownership is uncertain.

### A young guest

A guest that sleeps too soon after its boot can wake with a clock that stands still. So `held.sleep`
waits until the guest has been up for `IMP_SLEEP_MIN_GUEST_UPTIME_MS`, 1.5 seconds unless set. A use
that opens in that wait ends an `ifUnused` sleep, as an open use does.

## A restore, killed anywhere

```ts
const imp = await held.restore(filesID);
// => the imp, running if it ran or slept; in state "error" when the boot after the swap failed
```

1. `stage` copies the files while the guest still runs, and stores the mark of the copy. Its undo
   drops the copy.
2. `halt` stops the VM. Its undo boots the imp again, if it ran.
3. `swap` puts the copy in place of the disk, and proves by its mark that it is there. It refuses
   while the row names a VM. It is the final step.
4. `boot` starts the imp, if it ran or slept.
5. `clear` removes the old disk. A failure here is only logged, and the next clean-up removes it.

The code is in
[the restore operation](../../../services/daemon/src/core/life/restore/create-restore-operation.ts).
The stage is named for the work. At a start, the core reads the
[list of open work](./start-and-stop.md#start) before storage clears anything, and the driver keeps
the stages of that work. This holds for every step that leaves files behind. One commit after the
swap writes the new size, the files that the disk needs, whether the next boot
[makes a new identity](./files-and-checkpoints.md#whose-identity-a-disk-holds), and that the old
memory is gone.

| impd is killed                             | The next start finds                       | Then the restore                              |
| ------------------------------------------ | ------------------------------------------ | --------------------------------------------- |
| before the work is stored                  | nothing                                    | never happened                                |
| in `stage` or after it                     | the old disk, perhaps part of a stage      | stages again, and finishes                    |
| in `halt`, before or after its commit      | the old disk, a VM or none                 | stops what is there, and finishes             |
| after `swap` starts, before the disk moves | the old disk and a whole stage             | swaps, and finishes                           |
| in the middle of a ZFS swap                | no disk, and a whole stage                 | moves the stage in, and finishes              |
| after the disk moves, before the commit    | the new disk, the old size on the row      | sees that it was swapped, and writes the size |
| in `boot`                                  | the new disk, the right size, perhaps a VM | ends the boot's own work first, then finishes |
| in `clear`                                 | the new disk, and perhaps the old one      | removes the old one                           |
| in an undo                                 | the old disk                               | runs that undo again; the imp is as it was    |

- Files that are gone refuse the restore with `FILES_MISSING` before anything is stored.
- When `stage` fails, the guest has not been touched. When `swap` answers `unchanged`, an imp that
  ran boots again on its old disk, and one that slept still has its memory. When that boot is
  refused or fails, the undo has still ended: the imp is stopped or in `error` on its old disk, and
  the row gives both reasons.
- When `swap` is `unsettled`, neither disk is in place. After three tries the restore is parked, and
  no call on a hold but `remove` works on the imp, so nothing boots without a disk.
- When `boot` is refused, such as for memory, the imp is stopped on the new disk and isn't in
  `error`. The restore has succeeded, and the imp's row gives the reason.
- A lost stage fails the restore, and the imp boots again on its old disk.
- A program that somebody starts during a restore waits for the turn, as it does for any other
  change, and then runs on the disk that is in place. One that ran before is cut by `halt`. When the
  restore is parked, the start is refused with `PARKED`.
- When `boot` fails, the restore has happened. The imp is in `error` on the new disk, and the row
  says why.

## The hooks around a change

[Features and wiring](./features-and-wiring.md) says how a feature declares a hook. Each has 10
seconds, and one that throws counts as silent. All features' `beforeStop` hooks for one imp are
asked at the same time, so a stop waits 10 seconds for them at most. The other three hooks run one
feature after another, in the order of the feature list. A create, a restart and a restore ask
`beforeStart` when they get to their boot, so a restore that is refused there keeps the disk it
swapped in.

| Hook             | Asked                                                      | After a kill                                                                              | Silence means                                                                                   |
| ---------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `beforeStart`    | with memory granted, before the boot or the wake is stored | asked again before the guest can send                                                     | the start is refused                                                                            |
| `afterStart`     | after the row says `running`                               | asked by the next start of the guest, so a feature that must finish checks in `afterImps` | logged; the imp stays awake                                                                     |
| `beforeStop`     | before the work is stored                                  | asked again when its rows have not committed                                              | see below                                                                                       |
| `afterSlotFreed` | after the network device is gone                           | asked again                                                                               | the slot stays taken, and the hook is asked again within 5 minutes once its last call has ended |

| `StopNotice.how`      | An open use | `beforeStop` refuses | `beforeStop` is silent    |
| --------------------- | ----------- | -------------------- | ------------------------- |
| `ifUnused`            | refuses     | refuses              | refuses                   |
| `asked`               | no effect   | refuses              | refuses                   |
| `forced`              | no effect   | goes on              | goes on, see below        |
| a removal, any `how`  | no effect   | goes on              | goes on, without its rows |
| `restart`, `shutdown` | no effect   | goes on              | goes on, without its rows |

- The core commits optional rows from `beforeStop` with the new state. If an optional callback
  throws, the core rolls back only that callback's writes and logs the failure.
- For a forced sleep or stop, store the notice's `to` and `how` and the names of features with
  `requiredStopRows: 'forced'` before stopping the VM. Include silent features. A removal uses its
  own rules.
- After a kill, ask again with `guest: null` if the guest is gone. A refusal can't undo a stop.
- Once the VM has stopped, commit the new state, every required callback's writes and the end of the
  step together. If any required callback is missing or throws, roll back the transaction. Keep the
  step open as `unsettled` and ask again, even when the VM is already gone. After an interrupted
  commit, resume only if the step is still open. Retry as for any unsettled step and report `PARKED`
  with the cause after the last retry.
- A `restart` is the stop of a checkpoint restore and of a cold restart: the imp boots again at
  once. What holds for as long as an imp is awake goes on, so a lease survives both. A `forced` stop
  ends the lease.
- A removal asks with `to: 'gone'`, even for an imp that has no VM. An open use has no effect, a
  refusal is ignored, and a silent hook is passed over. The rows commit with the delete of the imp's
  row.
- `ifUnused` also refuses before the imp's `awakeUntilMs`.
- `afterSlotFreed` comes after an imp is removed, or after a start replaced its lease. A sleep and a
  stop keep the lease, so neither asks it.

## Parked work

Parked work is open, and nobody works on it. The rules here are for work of the core's own kinds. A
feature's stored work holds no turn, so when it is parked it closes no imp. The turn is given back
in the same step that parks it. A call that was waiting for the work answers `PARKED`, so its hold
ends and the turn goes to the next caller. At a start, the recovery gives the turn back itself.

- Each call on a hold of its imp answers `PARKED` with the reason, except `remove`. A wake by a
  request gets the same answer.
- `remove` ends the parked work as failed, and removes the imp.
- `writeImp` still works, since it changes no life: a policy or a grant can be narrowed.
- Parked work is tried again at each start, and is no longer shown as parked while it runs. An
  unsettled step and a failed undo are tried every minute as well, when nobody has the imp.
- A caller who follows the work sees the state `parked` and the reason, never `running`. A wait for
  it ends at once.
- Work of a kind that this impd doesn't know is finished by a release that knows the kind, or ended
  with its imp by `remove`. When it has no imp, a cancel by a manager of the host ends it as failed
  and undoes nothing, and the next clean-up clears what it left.
- A release that drops a kind [refuses the upgrade](../route.md#work-that-is-still-open) while work
  of that kind is open, and says how to settle it on the old release.
- Every other operation and every other imp goes on.
- The refusal has the reason and the operation's ID. `operations.list` gives the state `parked` and
  `parked: { why }`, the health answer counts them, and the log names the work, its kind and its
  step.

## What can arrive in the middle

| Event                       | A start                                                                                                              | A sleep                                   | A stop or a removal | A restore                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------- | ------------------------------------------- |
| impd is killed              | a wake goes on; a cold boot is stopped                                                                               | resumes or finishes                       | goes on             | goes on                                     |
| the host reboots            | wakes from the memory if it wasn't spent, else ends stopped                                                          | from a whole memory, asleep; else stopped | goes on             | goes on                                     |
| the guest or its VM dies    | the start fails, and says why                                                                                        | stopped, with the cause                   | goes on             | before the swap, goes on; after it, `error` |
| another change is asked for | waits for the turn                                                                                                   | waits                                     | waits               | waits                                       |
| a cancel                    | undoes a create; a client that leaves a wake changes nothing                                                         | none                                      | none                | undoes it before the swap; refused after    |
| the disk is full            | refused, or undone                                                                                                   | refused before the pause                  | goes on             | fails in `stage`, and the guest never stops |
| shutdown                    | no new work starts; what runs has the time that [stopping](./start-and-stop.md) gives, and is then cut, as by a kill | same                                      | same                | cut, as by a kill                           |
| an upgrade                  | finishes under the new impd, is parked, or [stops the upgrade](../route.md#work-that-is-still-open)                  | same                                      | same                | same                                        |

## What stays and what changes

| Behaviour                                                    |                                         | Held by the test                                                                                             |
| ------------------------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| A failed copy leaves the guest running                       | kept                                    | `create-checkpoints.test.ts`: "it leaves a running imp running on its own disk when a restore’s clone fails" |
| A failed swap leaves the imp stopped                         | changed: it boots again on its old disk | replaces "it leaves the imp stopped on its old disk when a restore’s swap fails after the kill"              |
| A sleeping imp keeps its memory while a fresh boot is tried  | kept                                    | `create-wakes.test.ts`: "it keeps the imp asleep while a fresh guest boots after a load that never resumed"  |
| A guest that resumed never wakes from that memory again      | kept                                    | `create-sleeps.test.ts`: "it never wakes from memory that a guest resumed from, and retention removes it"    |
| Work of an unknown kind ends as failed                       | changed: it is parked                   | new                                                                                                          |
| Leases end after a forced stop, in a write of their own      | changed: in the stop's commit           | new                                                                                                          |
| A restored older database never wakes memory that was used   | kept, by the `.used` file               | new, with a copy of the database from before the wake                                                        |
| Leases survive a checkpoint restore and a watchdog's restart | kept, by `restart`                      | new                                                                                                          |
| A removal ignores leases                                     | kept                                    | new                                                                                                          |

## What holds each rule

| Rule                                   | Held by                                             | A bad case that the check refuses | It can't see                      |
| -------------------------------------- | --------------------------------------------------- | --------------------------------- | --------------------------------- |
| A step after the final one has no undo | a type                                              | an `AfterStep` with an undo       | a step that harms on a second run |
| A shipped kind keeps its steps         | a saved list of kinds and steps, compared in a test | a renamed step                    | a step that changed what it does  |
| Rows of a stop can't refuse it         | a type: they return nothing                         | rows that return a refusal        | optional rows lost on a throw     |
| Only the core works on an imp's life   | import lint, and no driver in a feature's deps      | a feature that imports a driver   | code inside the core              |

## Builder decides

How a child finds its parent, how a parked operation is stored, the pause between tries, log
wording, and how the drivers are passed to the steps.

## Designer's calls and assumptions

- Three tries, a second apart, were chosen and not measured. They cover a device that is busy for a
  moment.
- A boot that was cut is stopped and not continued, as today. A guest halfway through its first boot
  can't be told from one that hangs.
- Assumption: each driver call that a step makes is safe to repeat, except the
  [two for templates](./drivers.md#the-vm-driver). The builder runs each of the others twice in the
  driver's contract test before a step relies on it. One that isn't safe gets a name or a record of
  its own first.

## Accepted risks

- A user who restores an imp and doesn't look sees an imp in `error` when its boot failed. The disk
  is right, and a start tries again.
- A driver that never answers holds its imp's turn. Calls on that imp wait, and the log names the
  step after a minute. A restart of impd ends the wait.

## Build it

1. Teach `libs/durable` the seven rules and the two new kinds of step, with no kind that uses them.
   Every kind of today passes its tests unchanged, except the unknown kind.
2. Store the restore as `imp.restore`, with stages named for their work in both disk drivers. Keep
   the rule for the old stage name until the [last step of the route](../route.md#18-clear-out).
3. Store the stop, the growth and the removal.
4. Move the create to `imp.new`, for every way that an imp is made.

The row writes of a boot, a wake and a sleep go to the one writer before step 2, in
[step 7 of the route](../route.md#7-one-writer-of-an-imps-state).

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `libs/`.

- [x] A cancel is refused once the final step has started, and undoes the work when it commits
      first: `it refuses a cancel once the final step has started` and
      `it undoes when the cancel commits first even from another runner` in
      `libs/durable/src/operations/create-operation-runner.test.ts`
- [x] Work of a kind that impd neither knows nor [has dropped](../route.md#work-that-is-still-open)
      is parked, and everything else starts:
      `it parks work of a kind it does not know, keeps its xfs stage and starts everything else` and
      `it parks work of a kind it does not know, keeps its zfs stage and starts everything else` in
      `impd/create-impd.test.ts`
- [x] Work whose steps changed places, or gained one in the middle, is parked on the real runner:
      `it parks work with $label after a cut at every transaction and starts everything else` in
      `libs/durable/src/operations/recover-operations.test.ts`
- [x] "it gives the turn back when a swap can't settle or an undo fails" passes, for a call and for
      a start: `it gives the turn of a restore call back when $cause` and
      `it gives the turn of a restore that a start goes on with back when $cause` in
      `core/life/restore/create-restore-operation.test.ts`
- [x] "it fails a restore whose stage was lost, and keeps the old disk" passes with both disk
      drivers: `it recovers an XFS restore after SIGKILL ($description)` in
      `vm/storage/create-xfs-disk-stages.small-fs.test.ts` and
      `it recovers a ZFS restore after SIGKILL ($description)` in
      `vm/storage/zfs/create-zfs-disk-stages.test.ts`
- [x] Parked work is shown as parked, and a wait for it ends:
      `#operations.wait shows parked work and ends the wait even at the current revision` and
      `#operations.wait explains a parked swap without publishing the disk path` in
      `features/events-and-operations/create-operation-routes.test.ts`
- [x] A cut start of a stopped imp leaves no VM, and the next start boots the imp once, for a kill
      at each stored write of a boot from the kernel or from a template:
      `it leaves a stopped imp stopped with no VM when impd dies in write $stop $moment of its start, and the next start boots it once`
      in `core/life/start/create-starts.test.ts` and
      `it settles the template restore of a stopped imp that impd dies in at write $stop $moment, and a later start restores once`
      in `core/life/start/start-cold-vm.test.ts`
- [x] An imp keeps its guest, on one VM or asleep, after a kill at each stored write of a wake or a
      sleep:
      `it wakes an imp once, from its memory, when impd dies in write $stop $moment of its wake` in
      `core/life/wake/create-wakes.test.ts` and
      `it leaves the imp $state with $vms VMs when impd dies in write $stop $moment of a sleep with force $force, and its guest lives through the next wake, sleep and wake`
      in `core/life/sleep/create-sleeps.test.ts`
- [x] A kill in each step of the other changes ends with the step finished or undone. A restore and
      a removal have lines of their own:
      `it finishes a create that a restart cut, or leaves nothing of it, wherever impd dies $moment with namespaces $netns`
      in `impd/create-impd.test.ts`,
      `it finishes an interrupted %s stop when the VM still exists at startup` and
      `it stores the forced stop with its rows once after an interruption $moment` in
      `core/life/stop/create-stored-stops.test.ts`,
      `it recovers watchdog work interrupted at boundary $cut during recovery $recovery` in
      `core/life/restart/create-restart-operation.test.ts`,
      `it interrupts $name $state $moment during recovery $recovery and fits the same VM` in
      `core/life/grow/create-grow-operation.test.ts`, and
      `it settles a capture cut at $boundary through full impd startup` and
      `it publishes one checkpoint and one event after a cut at %s` in
      `core/capture/create-synced-disk-capture.test.ts`
- [x] The imp matches its record after a kill at each stored write and driver call of a restore, and
      after a second kill while impd recovers, on both disk drivers:
      `it recovers an XFS restore after SIGKILL ($description)` in
      `vm/storage/create-xfs-disk-stages.small-fs.test.ts` and
      `it recovers a ZFS restore after SIGKILL ($description)` in
      `vm/storage/zfs/create-zfs-disk-stages.test.ts`
- [x] A restore of a running imp that is killed and then cancelled ends right too, for a kill at
      each stored write and driver call from its first row until the swap begins. From then on impd
      refuses the cancel. A restore whose boot fails ends right too:
      `it recovers an XFS restore after SIGKILL ($description)` in
      `vm/storage/create-xfs-disk-stages.small-fs.test.ts` and
      `it recovers a ZFS restore after SIGKILL ($description)` in
      `vm/storage/zfs/create-zfs-disk-stages.test.ts`
- [x] The same holds for a cancelled restore of a sleeping or a stopped imp, by the same two tests
- [x] A wake boots cold from memory that was used, though the database says it wasn't, for a copy of
      the database from before the wake and from each write before its resume:
      `it boots cold from memory that was used, though the database says it wasn’t, on a copy from before the wake`
      and
      `it boots cold from memory that was used, though the database says it wasn’t, on a copy from write $stop of the wake`
      in `core/life/wake/create-wakes.test.ts`
- [x] An imp whose guest was loaded and never ran stays asleep:
      `it fails and undoes a wake cut in its load whose lease was released, and keeps its memory asleep`
      in `impd/create-impd.test.ts`
- [x] An asked sleep waits until the guest has been up for 1.5 s:
      `it waits until a young guest has been up for 1.5 s before it sleeps it` in
      `core/life/sleep/create-sleeps.test.ts`
- [x] An idle sleep gives way to a use that opens in that wait:
      `it gives way to a request that opens while the sleep waits for a young guest` in
      `core/life/sleep/create-sleep-attempts.test.ts`
- [x] A sleep that makes room for another guest waits for it too:
      `it sleeps no guest before its 1.5 s when a boot needs its memory` in
      `core/life/sleep/create-sleep-attempts.test.ts`
- [x] A start is refused after the host's kernel had a fault, for a VM that died while impd was
      down: `it refuses a start until the host reboots when a VM disappeared while impd was down` in
      `core/life/match/check-liveness.test.ts`
- [x] That imp starts again once the host has rebooted:
      `it starts an imp whose VM a kernel fault took while impd was down once the host has rebooted`
      in `core/life/match/check-liveness.test.ts`
- [x] A removal that was cut is finished, for a kill at each step:
      `it interrupts removal at $name $state $moment and restarts without another request` in
      `core/life/remove/create-parked-removals.test.ts`
- [x] A stop and a restart end as failed when the VM won't die, name the VM, and boot nothing:
      `it keeps a survivor named without recording the stop and lets another stop finish` in
      `core/life/stop/create-stored-stops.test.ts` and
      `it asks the restart hook before a failed stop and keeps a surviving VM and its awake deadline`
      in `core/life/restart/create-restart-operation.test.ts`
- [x] A create that a feature refuses is undone: `it undoes a create that a feature refuses` in
      `imps/imps/imp-commands.test.ts`
- [x] A forced stop ends the leases in its commit, and a restart keeps them:
      `it commits lease cleanup once when a forced $command is interrupted $moment` and
      `it keeps the lease and hold through a watchdog %s` in `features/leases/create-leases.test.ts`
- [x] A required callback that throws or stays silent parks the forced stop after its retries, and
      recovery finishes the stop once, also after a kill during the commit:
      `it parks a forced $command after three failed writes, then asks again after the VM is gone`,
      `it retains the names of silent required hooks after restart and finishes only when every part returns`
      and `it stores the forced stop with its rows once after an interruption $moment` in
      `core/life/stop/create-stored-stops.test.ts`
- [x] A forced stop goes on past a silent optional hook, and an asked stop is refused:
      `it stops an imp whose optional hook never answers, when the stop is forced` and
      `it refuses an asked stop whose hook never answers` in
      `core/life/stop/create-stored-stops.test.ts`
- [x] The upgrade refuses an open `imp.create`, names its imp and leaves the database as it was:
      `it refuses a released database with %s and an open imp.create, names its imp and leaves the files as they were`
      in `platform/db/require-compatible-database.test.ts`
- [x] The bench workflow runs 50 wakes on the old build and the new one, which wake in turn, on real
      Firecracker. The median wake adds at most 5 ms for each added commit. On 31 December 2026,
      over 1,220 wakes of each build, ten added commits made the median wake 8.5 ms slower, so one
      costs about 0.9 ms (95% interval 0.4 to 1.3). From v9.0.0-rc.16 to the core, the median went
      from 105 to 110 ms, with no more commits in a wake than before
