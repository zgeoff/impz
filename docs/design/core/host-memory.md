# Who may use the host's memory

Imps share the host's RAM. This page settles whether an imp may start or grow, who sleeps to make
room for it, and when impd starts and stops counting its memory.

- Memory is granted in one queue, and nothing in that queue ever waits for an imp.
- A charge belongs to a VM. It ends when the core records that the VM is gone. For a VM that no imp
  row names, it ends when the VM's exit is proved.
- impd answers whether something would fit. No client adds it up.

[Guest memory](../../architecture/guests/memory.md) explains how impd measures, splits and caps
memory. Those rules stay, and this page doesn't repeat them.

## Asking for memory

A start asks before it launches its VM. A wake sets up its cgroup first, so that a host that can't
make one refuses the wake before anybody sleeps for it. A create copies its disk first, and its undo
removes the copy.

```ts
const grant = await memory.ask(
  { impID, vmID, name: 'web', why: 'wake', nowMib: 410, mostMib: 2048, pages: 'host' },
  signal,
);
// a MemoryGrant, or { kind: 'refused', code: 'RAM_BUDGET_EXCEEDED', message: '…', data: { budget: 'whole', … } }
```

The types are in [`host-memory.ts`](../contract/core/inside/host-memory.ts), and nothing outside the
core sees them. Call `grant.end()` only if the VM never launched or the plug is known not to have
taken effect.

| Asked for                         | `nowMib`                                                             | May others sleep?                 | Place in the queue |
| --------------------------------- | -------------------------------------------------------------------- | --------------------------------- | ------------------ |
| a boot                            | half of the base memory, by default                                  | yes                               | front              |
| a wake, also of a fork            | the larger of `ramMib` in the memory's notes and 256 MiB, by default | yes                               | front              |
| work that goes on after a restart | as for a boot or a wake                                              | no                                | front              |
| a grow                            | one step, and what the kernel needs to manage it                     | yes, but never the one that grows | back               |
| a boot template                   | half of its shape's memory, by default                               | no                                | back               |

- A grant replaces only the requesting VM's charge. A refusal leaves it intact.
- A start reserves `nowMib`. A grow adds `nowMib` to the larger of measured usage and the unexpired
  reservation. For example, a 128 MiB step including bookkeeping on 1,024 MiB reserves 1,152 MiB.
- Requests in front go first, each in the order it came. A grant is one step: the check and the
  charge happen together, so two requests never count the same free memory.
- Refuse an imp whose `mostMib` is over the budget before anybody sleeps for it. Refuse a request
  for huge pages that the pool can't hold in the same way.
- If the pool cannot fit an elastic boot, ask again for ordinary pages. Record and launch with the
  pages granted. A wake never changes its pages.
- When a wake is refused, the imp stays asleep and keeps its memory.
- For a helper imp, `chargeAs` gives the name for the priority patterns, so an image built for a
  priority imp uses the memory kept for it. It isn't stored. A helper imp never outlives a restart.
- Count the whole reservation of a start until its VM launches. For 25 s after each launch, or after
  a grow, count the larger of the reservation and what the host measures. The guest has
  [15 s to answer](./drivers.md#every-call-may-come-twice), and a measurement lags behind it. After
  that, use measured RAM. Keep any unsettled pool commitment.

## Making room

```ts
async function makeRoom(deps: MemoryDeps, ask: MemoryAsk, limit: Stop): Promise<Refused | null> {
  const passed = new Set<ImpID>(ask.impID === null ? [] : [ask.impID]);
  let isDiskFull = false;

  while (!limit.aborted) {
    const victim = pickVictim(
      await listCandidates(deps, ask),
      passed,
      await readShortfall(deps, ask),
    );

    if (limit.aborted) {
      break;
    }

    if (victim === 'enough') {
      return null;
    }

    if (victim === 'nobody') {
      break;
    }

    // never waits for the imp, and asks for no memory
    const refused = await deps.trySleep(victim);

    if (refused !== null) {
      passed.add(victim);
      isDiskFull ||= refused.code === 'DISK_FULL';
    }
  }

  if (limit.aborted) {
    return buildRefused('SERVICE_UNAVAILABLE', 'the host is still making room for web; try again');
  }

  return isDiskFull
    ? buildRefused('DISK_FULL', 'an idle imp had no room on disk for its memory')
    : buildRefused('RAM_BUDGET_EXCEEDED', 'no imp that may sleep would make enough room');
}
```

- Ask idle elastic guests for their spare memory first, once, with `tryUnplug`, and measure again.
- When all candidates together would not be enough, let nobody sleep, and refuse. Else sleep the one
  that was unused for longest, measure, and pick again.
- Leave out an imp that somebody holds or uses, and one whose `awakeUntilMs` is still to come.
  `trySleep` runs in `Beginner.runApart`, so a victim's sleep is impd's own work and never the
  operation that the caller gets. It checks these conditions again in the imp's turn, where each
  feature's `beforeStop` may refuse, such as for a lease.
- Leave out a priority imp when an ordinary one asks. Leave out an imp on huge pages when ordinary
  memory is short: its sleep frees none.
- A refusal says which budget ran short. It names the imps in the way only to a caller who may see
  them. When a victim had no disk to sleep to, it says `DISK_FULL`, since freeing disk is then what
  helps.

**A slow feature.** [The hooks of one victim](./life.md#the-hooks-around-a-change) cost at most 10 s
of silence before it is passed over. The queue waits for that. Count
[60 s](#designers-calls-and-assumptions) from the start of making room. At the limit, try no new
victim, and refuse the request with `SERVICE_UNAVAILABLE`. The message says that the host is still
making room and to try again.

Use the signal of the work that asks. A disconnect leaves
[work that goes on](./public-api.md#which-calls-answer-when) running. Cancellation ends the work's
wait without a grant, even while queued. Check cancellation and the deadline again before starting a
victim and in the same step that installs the grant. Let a sleep already under way finish before the
next grant.

**Enforcement.** Every 5 s, a pass of the core's own enters the queue at the back. It isn't a
`MemoryAsk`, since it asks for nothing. It has the same limit, and the log says when it couldn't
make room. It compares what is measured with the budget, leaves reservations out, and lets idle imps
sleep until the host fits, priority imps too.

## Why nothing here can wait in a circle

A caller may hold one imp's turn when it enters the queue. This is what each part may wait for:

| Who                                  | May wait for                                                     | Never waits for         |
| ------------------------------------ | ---------------------------------------------------------------- | ----------------------- |
| a caller that asks                   | its place in the queue                                           |                         |
| the request at the head of the queue | the host's readings, `trySleep`, a guest's answer, the pool lock | a turn, a transaction   |
| the sleep of a victim                | hooks for 10 s, its VM, the disk, the database, the pool lock    | the queue, another turn |
| a holder of the pool lock            | the host's readings and one limit in the kernel                  | anything above          |

- `MemoryDeps` has `trySleep` and no hold on another imp, so the queue can't start one.
- A sleep that fails wakes its guest again without asking. The charge ends only when `sleeping` is
  recorded, so the memory was never given away.
- The pool lock is a second, short lock. A victim's snapshot may need more pages while the queue
  waits for that victim, so `raisePool` must not enter the queue.
- Never ask for memory while you hold one of the slots for writing memory to disk. A victim needs
  one.
- Asking from inside a grant or a transaction throws at once. A feature's `beforeStop` could try to
  start another imp, which would wait for the request that waits for the hook. The turn guard marks
  a grant (`runInGrant`) as it marks a turn. Guard the work at the head of the queue, including the
  victim's hooks even when they run apart. The guard ends before the caller uses the grant.

## When a charge begins and ends

After commit, `follow` compares the old and new VM IDs. A rollback changes no charge. The stops and
failures below record a known outcome. A change of ID or row deletion alone cannot prove exit.

| Fact in the commit             | The charge                                                       |
| ------------------------------ | ---------------------------------------------------------------- |
| `running`                      | passes from the start's stored work to the VM that the row names |
| `sleeping`, `stopped`          | ends                                                             |
| `failed`, and the VM is gone   | ends                                                             |
| `failed`, and the VM won't die | stays, at the most that the VM may use                           |

Until the row says `running`, the start holds the grant, and undoing it ends the grant. When the VM
of an undone start won't die, the undo doesn't finish. Its work is parked and keeps the charge.

Only the memory service answers whether a VM ID holds a grant. Each launch asks it, and no launch
runs without one. When a VM exits before its memory loads, the start launches again under the same
ID, on the grant it already holds. A VM found after a restart has a charge and no grant, so work
that goes on asks first.

Some exits change no imp row. Report the exact VM ID to `observeExit` after a removal's stop commits
or a template, undo or orphan cleanup proves the VM gone. Do the same when a reading proves that the
VM of a parked removal exited. Keep a survivor charged even if its work failed.

The core's own tick for elastic guests starts each grow. A grow asks before it takes the turn, so
nobody waits for the imp while the grow waits for memory. Then it tries for the turn. Check that the
original VM still runs and owns the limit before raising it or sending the plug.

- If the turn is busy, the VM changed or the plug cannot be sent, end that grant. Do the same if a
  failed plug's readback proves the target didn't change. Restore the previous reservation and its
  expiry, allowance and commitment only for the same owner. If the old cap cannot be restored, keep
  the larger commitment.
- Until `end` or `keepGrow`, no reading can lower the pending grant. Call `grant.keepGrow()` if the
  plug succeeded or may have landed. A lost reply keeps the larger allowance and pool commitment
  until a fresh reading settles them. Call `beginPoolReading` before sampling. Ignore a result if
  the commitment changed meanwhile.
- Check [ownership through every limit write](./drivers.md#the-host-driver), including admission,
  adjustment and release. When a separate pool cap cannot be enforced, count the
  [full region](../../architecture/guests/memory.md#the-cap-on-pool-pages) for each VM. Lower a
  commitment only after the plug or unplug settles and all held pages fit under the smaller cap.

## After a restart

Charges live in memory. After mounting disks, match the VM driver's list to rows and stored work,
including parked children, templates and VMs no row names. Run `rebuild` before cut work asks for
memory. Count each VM once.

- Give `rebuild` the RAM to count. Use the host's measurement. Count a survivor of a failed stop or
  parked undo at its maximum, even after a restart.
- Use the VM's recorded page type. For huge pages, supply the full region and the commitment a
  verified cap can enforce. Count at least the pages held and the base plus the larger of plugged
  and requested memory. Use the full region if the guest is in error, its size is unreadable or the
  cap cannot be enforced.
- A failed reading proves no exit. Keep the last reliable charge or a known maximum. Without either,
  propagate the failure and retry the reading before using that space or sleeping another guest. A
  successful stop or a complete check that rules out the owner can prove absence.

Then let the cut work ask, with nobody else put to sleep for it. On adoption, pass the
[driver's verified ID pair](./drivers.md#the-vm-driver) to `observeAdoption` before any ask under
the new ID. Transfer the charge once.

A guest that runs stays running, even when there is no room for it. A guest that hasn't run yet
stays asleep with its memory. A paused one stays paused until the next pass finds room.

## "Would this fit?"

A client that chooses a host asks each host. The [public API](./public-api.md) owns the procedure,
`system.fits`. The answer about memory comes from the governor's
[`readFit`](../../../services/daemon/src/core/host-memory/create-read-fit.ts). `readFit` uses the
sums and the choice of victims that a grant uses, and waits in no queue. `readHostMemory` gives the
same answer to a feature, beside the host's figures:

```ts
await imps.readHostMemory({ name: 'web', memoryMib: 1024, maxMemoryMib: 4096 });
// { totalMib: 65536, usedMib: 41200, keptMib: 4096, pool: null, fit: 'after-sleep' }
//   'now'          it would start, and nobody would sleep for it
//   'after-sleep'  it would start if every idle imp that may sleep did
//   a refusal      it can't start now, and why
```

The first two count as a fit. On a host where nothing else changes and nothing fails, `now` is
right. `after-sleep` and a refusal can be too careful when idle guests hold memory that they don't
use: find the reason under [accepted risks](#accepted-risks). The answer keeps no memory for the
caller, and another request may come first. Without an argument, the call gives the figures for host
info and telemetry, and `fit` is `null`.

## When something arrives in the middle

| Event                                       | What happens                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| the work cancels while waiting              | it loses its place and receives no grant                                           |
| a client disconnects during a start or wake | the operation keeps its place                                                      |
| the imp is destroyed while its start waits  | the destroy waits for the turn                                                     |
| impd stops                                  | `stopping` ends every wait with a refusal, and victims already on their way finish |
| a VM dies                                   | repair records `stopped`, which ends the charge                                    |
| a VM can't be measured                      | the VM counts at its last charge, or the most it may use                           |

## What stays as it is, and what changes

| Behaviour                                    | Here                      | Test                                                                                                                    |
| -------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Nobody sleeps when it would not help         | kept                      | `it refuses an admit that sleeping the other idle imps cannot make room for, and sleeps none`                           |
| Requests that somebody waits for go first    | kept                      | `it admits a waiting foreground admission before a background admission, a grow and an enforce pass queued ahead of it` |
| Priority imps keep their memory              | kept                      | `it sleeps no priority imp to make room for an imp outside the priority patterns`                                       |
| Each path that ends a VM releases its memory | dropped: `follow` does it | `it ends a charge for each fact that ends a VM, and for no other: $name`                                                |
| Clients work out where an imp fits           | dropped                   | `#readFit answers what a grant then does on any host whose guests hold no spare memory`                                 |

## Designer's calls and assumptions

- The owner set the limit on making room at 60 s on 30 December 2026, without timing sleeps on a
  spinning disk.
- ~~Once, at the end of v9, compare the charges with the running VMs on a host that has run for a
  day.~~ The owner dropped this trial on 1 January 2027, to finish the rebuild and try it in use.
- The 25 s, the 5 s and the default shares are inherited. Victims are tried one after another,
  because nobody knows what a sleep frees until it is measured.

## Accepted risks

- A guest that works against impd can take pages past its charge from the huge page pool, and
  another VM may die for it.
  [Guest memory](../../architecture/guests/memory.md#the-cap-on-pool-pages) says why.
- A hook that never answers slows every start on a full host. The log names its feature.
- On a slow disk, impd can refuse a start because a large imp took more than 60 s to go to sleep.
  The person sees the refusal when that sleep ends, and a retry works.
- When the host's own disk hangs, a victim's sleep never returns, and every start that needs memory
  queues behind it. The 60 s limit can't end that sleep. The person who runs the host notices,
  because everything else that uses the disk hangs too, and repairs the disk.
- "Would this fit?" can say `after-sleep` when a grant would put nobody to sleep, or refuse when a
  grant would find room. A grant first takes back the memory that idle guests don't use. Nobody
  knows how much comes back until they give it, and asking them would change the host. After a false
  `after-sleep`, a create that nothing else refuses works and puts nobody to sleep. After a false
  refusal, `impz create --place` skips the host. The person sees the host's name with the reason,
  and can create the imp there with `--host`.
- "Would this fit?" can say `after-sleep` on a host whose disk has no room for the memory of the
  imps that would sleep. The create is then refused with `DISK_FULL`, which tells the person to free
  disk space.

## Builder decides

- how the queue and the charges are kept in memory, and the wording of refusals

## Build steps

1. Move the governor into the core and give it `MemoryDeps`, changing nothing.
2. Charge by VM, and call `follow` from the one writer. Delete each release that it replaces.
3. Add the 60 s limit and the check for a grant inside a grant.
4. Answer `readHostMemory`, and delete the sums in the clients.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`, except those in `services/daemon/e2e/`.

- [x] Two boots make room by sleeping each other's imps, and a create for which another imp slept is
      answered with its own operation:
      `it admits two competing boots without waiting on a held victim or returning a sleep operation`
      in `core/host-memory/create-memory-queue.test.ts`
- [x] The same for a start and a wake:
      `it answers a $kind with its own imp, and keeps the other imp's sleep apart` in
      `core/host-memory/create-memory-queue.test.ts`
- [x] `it throws when a beforeStop hook starts another imp under a grant` in
      `core/host-memory/create-memory-queue.test.ts`
- [x] `it ends a charge for each fact that ends a VM, and for no other: $name` in
      `core/host-memory/ram-governor.test.ts`
- [x] The charge of a VM that would not die stays, also after a restart:
      `it keeps the pool cap and charge of a failed wake whose VM will not die, until the parked undo ends it`
      in `imps/imps/imp-vm-ops.test.ts`
- [x] The answer is `DISK_FULL` when the imps in the way have no disk to sleep to:
      `it answers DISK_FULL when the imps in the way have no disk to sleep to` in
      `core/host-memory/create-memory-queue.test.ts`
- [x] `it gives up after 60 s of hooks that do not answer`, with a test clock, in
      `core/host-memory/ram-governor.test.ts`
- [x] `it counts every VM that runs before cut work asks for memory` in
      `core/host-memory/create-memory-queue.test.ts`
- [x] The answer is "now" exactly when a grant would sleep nobody, over generated hosts whose guests
      hold no spare memory:
      `#readFit answers what a grant then does on any host whose guests hold no spare memory` in
      `core/host-memory/ram-governor.test.ts`
- [x] The answer is "now" only when a grant would sleep nobody, over generated hosts whose guests
      may hold spare memory:
      `#readFit answers "now" only when a grant then sleeps nobody, on any host whose guests may hold spare memory`
      in `core/host-memory/ram-governor.test.ts`
- [x] On a host with KVM, a boot on a full host puts an idle imp to sleep and starts:
      `it sleeps an idle guest to boot another on a full host` in
      `services/daemon/e2e/enforce-admission.test.ts`
