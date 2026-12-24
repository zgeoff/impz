# Who may use the host's memory

Imps share the host's RAM. This page settles whether an imp may start or grow, who sleeps to make
room for it, and when impd starts and stops counting its memory.

- Memory is granted in one queue, and nothing in that queue ever waits for an imp.
- A charge belongs to a VM. It ends when the core records that the VM is gone, and at no other
  place.
- impd answers whether something would fit. No client adds it up.

[Guest memory](../../architecture/guests/memory.md) explains how impd measures, splits and caps
memory. Those rules stay, and this page doesn't repeat them.

## Asking for memory

A start asks before it changes anything on the host:

```ts
const grant = await memory.ask(
  { impID, vmID, name: 'web', why: 'wake', nowMib: 410, mostMib: 2048, pages: 'host' },
  signal,
);
// a Grant, or { kind: 'refused', code: 'RAM_BUDGET_EXCEEDED', message: '…', data: { budget: 'whole', … } }
```

```ts
// core, host memory. Nothing outside the core sees it.
interface MemoryAsk {
  readonly impID: ImpID | null; // null for a boot template
  readonly vmID: string;
  readonly name: string | null; // what the priority patterns are matched with
  readonly why: 'boot' | 'wake' | 'recover' | 'grow' | 'template';
  readonly nowMib: number; // counted until the host has measured the VM
  readonly mostMib: number; // refused at once when this is over the budget
  readonly pages: 'host' | 'huge';
}

interface Grant {
  readonly end: () => void; // the VM never came to be, or the grow was not sent
}

interface HostMemory {
  readonly ask: (ask: MemoryAsk, signal: Stop) => Promise<Grant | Refused>;

  // The core's one writer of an imp's status calls this after each commit. It ends the charge of a VM
  // that "before" names and "after" doesn't.
  readonly follow: (before: ImpStatus | null, after: ImpStatus | null) => void;

  // Before a snapshot that reads more than the VM holds, and after a plug or an unplug has settled.
  // Neither enters the queue.
  readonly raisePool: (vmID: string, mib: number) => Promise<Refused | null>;
  readonly settlePool: (vmID: string, mib: number) => Promise<void>;

  // From what runs on this host, before any cut work goes on.
  readonly rebuild: (vms: readonly { readonly vmID: string; readonly imp: Imp }[]) => Promise<void>;
}
```

| Asked for                         | `nowMib`                                                             | May others sleep?                 | Place in the queue |
| --------------------------------- | -------------------------------------------------------------------- | --------------------------------- | ------------------ |
| a boot                            | half of the base memory, by default                                  | yes                               | front              |
| a wake, also of a fork            | the larger of `ramMib` in the memory's notes and 256 MiB, by default | yes                               | front              |
| work that goes on after a restart | as for a boot or a wake                                              | no                                | front              |
| a grow                            | one step, and what the kernel needs to manage it                     | yes, but never the one that grows | back               |
| a boot template                   | half of its shape's memory, by default                               | no                                | back               |

- Requests in front go first, each in the order it came. A grant is one step: the check and the
  charge happen together, so two requests never count the same free memory.
- Refuse an imp whose `mostMib` is over the budget before anybody sleeps for it. Refuse a request
  for huge pages that the pool can't hold in the same way.
- An elastic imp that the pool has no room for boots on ordinary pages. A wake never changes its
  pages.
- When a wake is refused, the imp stays asleep and keeps its memory.
- For a helper imp, `chargeAs` gives the name for the priority patterns, so an image built for a
  priority imp uses the memory kept for it. It isn't stored. A helper imp never outlives a restart.
- For 25 s, count the larger of `nowMib` and what the host measures. A guest has 15 s to answer, and
  a measurement lags behind it. After that, the measurement counts alone.

## Making room

```ts
async function makeRoom(needs: MemoryNeeds, ask: MemoryAsk, limit: Stop): Promise<Refused | null> {
  const passed = new Set<ImpID>(ask.impID === null ? [] : [ask.impID]);
  let isDiskFull = false;

  while (!limit.aborted) {
    const victim = pickVictim(
      await listCandidates(needs, ask),
      passed,
      await readShortfall(needs, ask),
    );

    if (victim === 'enough') {
      return null;
    }

    if (victim === 'nobody') {
      break;
    }

    // never waits for the imp, and asks for no memory
    const refused = await needs.trySleep(victim);

    if (refused !== null) {
      passed.add(victim);
      isDiskFull ||= refused.code === 'DISK_FULL';
    }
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
  `trySleep` checks that again in the imp's turn, where each feature's `beforeStop` may refuse, such
  as for a lease.
- Leave out a priority imp when an ordinary one asks. Leave out an imp on huge pages when ordinary
  memory is short: its sleep frees none.
- A refusal says which budget ran short. It names the imps in the way only to a caller who may see
  them. When a victim had no disk to sleep to, it says `DISK_FULL`, since freeing disk is then what
  helps.

**A slow feature.** [The hooks of one victim](./life.md#the-hooks-around-a-change) cost at most 10 s
of silence before it is passed over. The queue waits for that. No new victim is tried after 60 s,
and the request is refused. A caller who leaves ends its own wait through `signal`, also in the
middle of making room.

**Enforcement.** Every 5 s, a request with no imp of its own enters at the back. It compares what is
measured with the budget, leaves reservations out, and lets idle imps sleep until the host fits,
priority imps too.

## Why nothing here can wait in a circle

A caller may hold one imp's turn when it enters the queue. The rest follows from what each part
waits for:

| Who                                  | May wait for                                                     | Never waits for         |
| ------------------------------------ | ---------------------------------------------------------------- | ----------------------- |
| a caller that asks                   | its place in the queue                                           |                         |
| the request at the head of the queue | the host's readings, `trySleep`, a guest's answer, the pool lock | a turn, a transaction   |
| the sleep of a victim                | hooks for 10 s, its VM, the disk, the database, the pool lock    | the queue, another turn |
| a holder of the pool lock            | the host's readings and one limit in the kernel                  | anything above          |

- `MemoryNeeds` has `trySleep` and no hold on another imp, so the queue can't start one.
- A sleep that fails wakes its guest again without asking. The charge ends only when `sleeping` is
  recorded, so the memory was never given away.
- The pool lock is a second, short lock. A victim's snapshot may need more pages while the queue
  waits for that victim, so `raisePool` must not enter the queue.
- Never ask for memory while you hold one of the slots for writing memory to disk. A victim needs
  one.
- Asking from inside a grant or a transaction throws at once. A feature's `beforeStop` could try to
  start another imp, which would wait for the request that waits for the hook. The turn guard marks
  a grant (`runInGrant`) as it marks a turn.

## When a charge begins and ends

`decideImpChange` is the one place that knows whether an imp has a VM, so its facts end charges. The
other facts change none:

| Fact in the commit             | The charge                                                       |
| ------------------------------ | ---------------------------------------------------------------- |
| `running`                      | passes from the start's stored work to the VM that the row names |
| `sleeping`, `stopped`          | ends                                                             |
| `failed`, and the VM is gone   | ends                                                             |
| `failed`, and the VM won't die | stays, at the most that the VM may use                           |

Until the row says `running`, the start holds the grant, and undoing it ends the grant. When the VM
of an undone start won't die, the undo doesn't finish. Its work is parked and keeps the charge.

A grow asks before it takes the turn, so nobody waits for the imp while the grow waits for memory.
Then it tries for the turn. When somebody has the imp, it ends the grant and asks again at the next
tick. When the answer to a plug is lost, the larger charge stays until the guest can be read.

## After a restart

Charges live in memory. `rebuild` runs after the disks are mounted and before any cut work goes on:

1. Count each VM that the VM driver finds, at what the host measures for it.
2. Count a guest on huge pages at what it holds or has asked for. When it can't be read, or its imp
   is in error, count the most that it may use.
3. Then let the cut work ask, with nobody else put to sleep for it.

A guest that runs stays running, also when there is no room for it. A guest that hasn't run yet
stays asleep with its memory. A paused one stays paused until the next pass finds room.

## "Would this fit?"

A client that chooses a host asks each host. The [public API](./public-api.md) owns the procedure,
`system.fits`. Its answer about memory comes from the same function that grants:

```ts
await imps.readHostMemory({ name: 'web', memoryMib: 1024, maxMemoryMib: 4096 });
// { totalMib: 65536, usedMib: 41200, keptMib: 4096, pool: null, fit: 'after-sleep' }
//   'now'          it would start, and nobody would sleep for it
//   'after-sleep'  it would start if every idle imp that may sleep did
//   a refusal      it can't start now, and why
```

The first two count as a fit. The answer promises nothing, since another request may come first.
Without an argument, the call gives the figures for host info and telemetry, and `fit` is `null`.

## When something arrives in the middle

| Event                                      | What happens                                                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------- |
| the caller leaves while it waits           | its place goes, and nothing was charged                                            |
| the imp is destroyed while its start waits | the destroy waits for the turn, or cancels the start first                         |
| impd stops                                 | `stopping` ends every wait with a refusal, and victims already on their way finish |
| a VM dies                                  | repair records `stopped`, which ends the charge                                    |
| a VM can't be measured                     | the VM counts at its last charge, or the most it may use                           |

## What stays as it is, and what changes

| Behaviour                                    | Here                      | Test                                                                                                                    |
| -------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Nobody sleeps when it would not help         | kept                      | `it refuses an admit that sleeping the other idle imps cannot make room for, and sleeps none`                           |
| Requests that somebody waits for go first    | kept                      | `it admits a waiting foreground admission before a background admission, a grow and an enforce pass queued ahead of it` |
| Priority imps keep their memory              | kept                      | `it sleeps no priority imp to make room for an imp outside the priority patterns`                                       |
| Each path that ends a VM releases its memory | dropped: `follow` does it | the builder writes one for each fact                                                                                    |
| Clients work out where an imp fits           | dropped                   | the builder writes one that compares the answer with a grant                                                            |

## Designer's calls and assumptions

- 60 s for making room is chosen. Before you build on it, take the time of 10 sleeps on a host with
  spinning disks. When they take longer, set the limit to twice that.
- The 25 s, the 5 s and the default shares are inherited. Victims are tried one after another,
  because nobody knows what a sleep frees until it is measured.

## Accepted risks

- A guest that works against impd can take pages past its charge from the huge page pool, and
  another VM may die for it.
  [Guest memory](../../architecture/guests/memory.md#the-cap-on-pool-pages) says why.
- A hook that never answers slows every start on a full host. The log names its feature.

## Builder decides

- how the queue and the charges are kept in memory, and the wording of refusals

## Build steps

1. Move the governor into the core and give it `MemoryNeeds`, changing nothing.
2. Charge by VM, and call `follow` from the one writer. Delete each release that it replaces.
3. Add the 60 s limit and the check for a grant inside a grant.
4. Answer `readHostMemory`, and delete the sums in the clients.

## Done when

- [ ] `it starts two imps that each need the other to sleep, and neither start hangs`
- [ ] `it throws when a beforeStop hook starts another imp under a grant`
- [ ] `it ends a charge for each fact that ends a VM, and for no other`
- [ ] `it keeps the charge of a VM that would not die, also after a restart`
- [ ] `it answers DISK_FULL when the imps in the way have no disk to sleep to`
- [ ] `it gives up after 60 s of hooks that do not answer`, with a test clock
- [ ] `it counts every VM that runs before cut work asks for memory`
- [ ] `it answers "now" exactly when a grant would sleep nobody`, over generated hosts
- [ ] On a host with KVM: a boot on a full host puts an idle imp to sleep and starts.
