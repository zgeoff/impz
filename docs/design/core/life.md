# How each change of an imp's life finishes after a crash

Each change of an imp's life is one stored operation, and the core alone starts it: a create, a wake
and a sleep, as well as a checkpoint restore, a stop, a removal and a disk growth. After a kill it
finishes, undoes itself, or stays open and says why.

It starts with what the library of stored work, `libs/durable`, must learn.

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
// libs/durable, beside today's step
export interface Step<Ports> {
  readonly name: string;
  readonly run: (ports: Ports) => Promise<{ readonly fact: ImpFact | null }>;
  readonly undo?: (ports: Ports) => Promise<ImpFact | null>; // safe when the step never began
}

export interface FinalStep<Ports> {
  readonly name: string;
  readonly isFinal: true;
  readonly run: (
    ports: Ports,
  ) => Promise<
    | { readonly kind: 'done'; readonly fact: ImpFact }
    | { readonly kind: 'unchanged' | 'unsettled'; readonly why: string }
  >;
}

export interface AfterStep<Ports> {
  readonly name: string;
  readonly isAfterFinal: true; // no undo
  readonly run: (ports: Ports) => Promise<{ readonly fact: ImpFact | null }>;
}
```

The library knows nothing of imps, so in it a fact is the write that commits with the step's end.
The core turns a fact into that write with [one function](./the-imp.md#the-status-of-an-imp).

1. **A final step reads the cancel in the transaction that starts it.** One of the two commits
   first. If the cancel does, the work is undone. If the step does, the cancel is refused with
   `TOO_LATE`.
2. **Nothing is undone once a final step is done.** The work has succeeded, whatever the steps after
   it find.
3. **`unchanged` undoes the work. `unsettled` leaves it open,** and the same step runs again.
4. **An undo starts with the step that was cut,** and not with the one before it.
5. **A step after the final one, an unsettled one and an undo run again** when they throw: three
   times, a second apart. Then the work is parked.
6. **Work that this impd doesn't know is parked.** It never ends by itself as failed.
   `decideRecovery` parks a stored kind that is unknown, and one whose list of steps differs in any
   way from the stored list: a step more, a step less, or two that changed places.
7. **A child ends before its parent goes on.** A boot inside a restore is stored work of its own,
   and recovery runs it first. Work on different imps recovers side by side.

A step that has a fact commits by itself, and so does the start of a final step. An added commit may
add at most 5 ms to the median wake or create. The builder measures one before the first kind moves
over. If it costs more, the step's end and the next start share a commit, as they do when a step has
no fact.

## The kinds of work

| Kind          | Steps, with the final one in bold                     | Cut before the final step ends                                          | Fails                                     |
| ------------- | ----------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------- |
| `imp.new`     | disk, boot, **finish**                                | copies the disk again, boots                                            | see below                                 |
| `vm.boot`     | as today                                              | the VM is stopped, and the caller's work decides                        | the imp is in `error`                     |
| `vm.wake`     | as today: launch, load memory, resume, wait for guest | goes on from its step                                                   | boots cold, or stays asleep               |
| `vm.sleep`    | as today: copy, pause, write memory, stop, commit     | before the memory is whole, the guest resumes; after it, the sleep ends | the guest resumes                         |
| `imp.stop`    | **stop**                                              | stops again                                                             | `error`, with the VM named                |
| `imp.restore` | stage, halt, **swap**, boot                           | goes on                                                                 | see below                                 |
| `imp.grow`    | **grow**, fit                                         | grows again, to the same size                                           | the guest's part waits for the next start |
| `imp.remove`  | **stop**, network, disk, row                          | goes on until the row is gone                                           | parked                                    |

- The core takes the imp's turn for the work, and gives it back when the work ends or is parked.
- A kind's list of steps never changes once it has shipped. A new list is a new kind, and impd still
  finishes the old one until the [last step of the route](../route.md#18-clear-out). So `imp.create`
  and `vm.fork-memory` stay known until then, and nothing starts them.
- A wake has no final step. Its undo is to stop the VM, which is right at any point. The commit that
  starts `resume` spends the saved memory, because the guest may write to its disk from then on.
- Capturing files for a checkpoint or a fork is stored work too, and changes no state of the imp.
  [Saved files](./files-and-checkpoints.md) says what a cut one leaves.
- A caller may get the ID of the work as soon as it is stored: see
  [the public API](./public-api.md#which-calls-answer-when).

**A create** ends in `finish`, which reads how the boot ended. A guest that didn't come up leaves
the imp in `error`, for someone to look into. A cancel, a broken disk or a refusal of memory undoes
the work, and no imp is left. A create can be cancelled until `finish` starts.

**A start** returns at once when the imp runs. It wakes a sleeping imp, and boots any other cold.
When the memory doesn't load, the same call boots cold and records why. The saved memory goes only
when the fresh boot has its host memory. A refusal for memory leaves the imp as it was.

**A removal** needs no undo, and takes an imp in any state. The network's lease keeps the slot until
every feature's `afterSlotFreed` has returned, so the removal doesn't wait for them. The row goes
last, with every row that is about the imp. Its [checkpoints](./files-and-checkpoints.md) stay while
somebody holds them.

**A VM that won't die** stays named on the row, and the imp is in `error`. No VM starts beside it:
`start` and `restore` answer `VM_ALIVE`. Stop or remove the imp to try again.

## A restore, killed anywhere

```ts
const imp = await held.restore(filesID);
// => the imp, running if it ran or slept; in state "error" when the boot after the swap failed
```

```ts
export const RESTORE_STEPS = [
  { name: 'stage', run: copyFilesToStage, undo: dropStage }, // the guest still runs
  { name: 'halt', run: stopVm, undo: bootIfItRan },
  { name: 'swap', isFinal: true, run: swapDisk },
  { name: 'boot', isAfterFinal: true, run: bootIfItWasAwake },
];
```

The stage is named for the work, and [the disk driver](./drivers.md) keeps the stages of open work
when it starts. One commit after the swap writes the new size, the files that the disk needs,
whether the next boot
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
| in an undo                                 | the old disk                               | runs that undo again; the imp is as it was    |

- When `stage` fails, the guest has not been touched. When `swap` answers `unchanged`, an imp that
  ran boots again on its old disk, and one that slept still has its memory.
- When `swap` is `unsettled`, neither disk is in place. Until it settles, the restore stays open and
  no call but `remove` works on the imp, so nothing boots without a disk.
- When `boot` is refused, such as for memory, the imp is stopped on the new disk.
- When `boot` fails, the restore has happened. The imp is in `error` on the new disk, and the row
  says why.

## The hooks around a change

[Features and wiring](./features-and-wiring.md) says how a feature declares a hook. Each has 10
seconds, and one that throws counts as silent. All features' `beforeStop` hooks for one imp are
asked at the same time, so a stop waits 10 seconds for them at most. The other three hooks run one
feature after another, in the order of the feature list.

| Hook             | Asked                                          | After a kill                                                                              | Silence means                                          |
| ---------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `beforeStart`    | with memory granted, before the work is stored | asked again before the guest can send                                                     | the start is refused                                   |
| `afterStart`     | after the row says `running`                   | asked by the next start of the guest, so a feature that must finish checks in `afterImps` | logged; the imp stays awake                            |
| `beforeStop`     | before the work is stored                      | asked again when its rows have not committed                                              | see below                                              |
| `afterSlotFreed` | after the network device is gone               | asked again                                                                               | the slot stays taken, and the hook is asked every 30 s |

| `StopNotice.how`      | An open use | `beforeStop` refuses | `beforeStop` is silent    |
| --------------------- | ----------- | -------------------- | ------------------------- |
| `ifUnused`            | refuses     | refuses              | refuses                   |
| `asked`               | no effect   | refuses              | refuses                   |
| `forced`              | no effect   | goes on              | goes on, without its rows |
| `restart`, `shutdown` | no effect   | goes on              | goes on, without its rows |

- Rows from `beforeStop` commit with the new state, and can't refuse it. When they throw, they alone
  are lost, and the log says so.
- After a kill the guest may be gone. The hook then gets `guest: null`, and a refusal changes
  nothing.
- A `restart` is the stop of a checkpoint restore and of a cold restart: the imp boots again at
  once. What holds for as long as an imp is awake goes on, so a lease survives both. After a
  `forced` stop it ends.
- A removal asks with `to: 'gone'`.

## Parked work

Parked work is open, and nobody works on it. The turn is given back in the same step that parks it.
A call that was waiting for the work answers `PARKED`, so its hold ends and the turn goes to the
next caller. At a start, the recovery gives the turn back itself.

- Each call on a hold of its imp answers `PARKED` with the reason, but for `remove`. A wake by a
  request gets the same answer.
- `remove` ends the parked work as failed, and removes the imp.
- Parked work is tried again at each start. An unsettled step and a failed undo are tried every
  minute as well, when nobody has the imp.
- Every other operation and every other imp goes on.
- The refusal has the reason and the operation's ID. `operations.list` gives `parked: { why }` on
  the operation, the health answer counts them, and the log names the work, its kind and its step.

## What can arrive in the middle

| Event                       | A start                                                                               | A sleep                                   | A stop or a removal | A restore                                   |
| --------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------- | ------------------------------------------- |
| impd is killed              | a wake goes on; a cold boot is stopped                                                | resumes or finishes                       | goes on             | goes on                                     |
| the host reboots            | wakes from the memory if it wasn't spent, else ends in `error`                        | from a whole memory, asleep; else stopped | goes on             | goes on                                     |
| the guest or its VM dies    | the start fails, and says why                                                         | stopped, with the cause                   | goes on             | before the swap, goes on; after it, `error` |
| another change is asked for | waits for the turn                                                                    | waits                                     | waits               | waits                                       |
| a cancel                    | undoes a create; a client that leaves a wake changes nothing                          | none                                      | none                | undoes it before the swap; refused after    |
| the disk is full            | refused, or undone                                                                    | refused before the pause                  | goes on             | fails in `stage`, and the guest never stops |
| shutdown                    | no new work starts; what runs has the time that [stopping](./start-and-stop.md) gives | same                                      | same                | cut, as by a kill                           |
| an upgrade                  | finishes under the new impd, or is parked                                             | same                                      | same                | same                                        |

## What stays and what changes

| Behaviour                                                    |                                         | Held by the test                                                                                                |
| ------------------------------------------------------------ | --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| A failed copy leaves the guest running                       | kept                                    | `checkpoint-service.test.ts`: "it leaves a running imp running on its own disk when a restore’s clone fails"    |
| A failed swap leaves the imp stopped                         | changed: it boots again on its old disk | replaces "it leaves the imp stopped on its old disk when a restore’s swap fails after the kill"                 |
| A sleeping imp keeps its memory while a fresh boot is tried  | kept                                    | `make-wake-imp-vm.test.ts`: "it keeps the imp asleep while a fresh guest boots after a load that never resumed" |
| A guest that resumed never wakes from that memory again      | kept                                    | `make-sleep-imp-vm.test.ts`: "it never wakes from memory that a guest resumed from, and retention removes it"   |
| Work of an unknown kind ends as failed                       | changed: it is parked                   | new                                                                                                             |
| Leases end after a forced stop, in a write of their own      | changed: in the stop's commit           | new                                                                                                             |
| Leases survive a checkpoint restore and a watchdog's restart | kept, by `restart`                      | new                                                                                                             |
| A removal ignores leases                                     | kept                                    | new                                                                                                             |

## What holds each rule

| Rule                                   | Held by                                             | A bad case that the check refuses | It can't see                          |
| -------------------------------------- | --------------------------------------------------- | --------------------------------- | ------------------------------------- |
| A step after the final one has no undo | a type                                              | an `AfterStep` with an undo       | a step that harms on a second run     |
| A shipped kind keeps its steps         | a saved list of kinds and steps, compared in a test | a renamed step                    | a step that changed what it does      |
| Rows of a stop can't refuse it         | a type: they return nothing                         | rows that return a refusal        | rows that throw, which are lost alone |
| Only the core works on an imp's life   | import lint, and no driver in a feature's needs     | a feature that imports a driver   | code inside the core                  |

## Builder decides

How a child finds its parent, how a parked operation is stored, the pause between tries, log
wording, and how the drivers are passed to the steps.

## Designer's calls and assumptions

- Three tries, a second apart, were chosen and not measured. They cover a device that is busy for a
  moment.
- A boot that was cut is stopped and not continued, as today. A guest halfway through its first boot
  can't be told from one that hangs.
- Assumption: each driver call that a step makes is safe to repeat. The builder runs each one twice
  in the driver's contract test before a step relies on it. One that isn't safe gets a name or a
  record of its own first.

## Accepted risks

- A user who restores an imp and doesn't look sees an imp in `error` when its boot failed. The disk
  is right, and a start tries again.
- A driver that never answers holds its imp's turn. Calls on that imp wait, and the log names the
  step after a minute. A restart of impd ends the wait.

## Build it

1. Teach `libs/durable` the seven rules, with no kind that uses them. Every kind of today passes its
   tests unchanged, but for the unknown kind.
2. Store the restore as `imp.restore`, with stages named for their work in both disk drivers. Keep
   the rule for the old stage name until the [last step of the route](../route.md#18-clear-out).
3. Store the stop, the growth and the removal.
4. Move the create to `imp.new`, for every way that an imp is made.
5. Bring the row writes of a boot, a wake and a sleep to the one writer.

## Done when

- [ ] "it refuses a cancel once the final step has started" passes, and so does "it undoes when the
      cancel commits first".
- [ ] "it parks work of a kind it does not know, and starts everything else" passes.
- [ ] "it parks work whose steps changed places, or gained one in the middle" passes on the real
      runner.
- [ ] "it gives the turn back when a swap can't settle or an undo fails" passes, for a call and for
      a start.
- [ ] "it undoes the step that was cut" passes for a kill in each step.
- [ ] "it matches the imp to its record after a kill at each stored write and driver call of a
      restore" passes with both disk drivers, with one kill and with two.
- [ ] The same test passes with a cancel at each point, and with a boot that fails.
- [ ] "it finishes a removal that was cut" passes for a kill at each step.
- [ ] "it ends the leases in the commit of a forced stop" passes, and "it keeps the leases of an imp
      that restarts" does.
- [ ] "it stops an imp whose hook never answers" passes for `forced`, and is refused for `asked`.
- [ ] "it finishes a create that the release before stored" passes.
- [ ] On a host with real Firecracker, the median wake adds at most 5 ms for each added commit.
