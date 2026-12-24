# Putting an unused imp to sleep

When is an imp unused, and who puts it to sleep?

An imp that nobody uses for 60 seconds goes to sleep and gives its memory back. Nobody asks for it,
and the next request wakes the imp. This page is a sketch of the feature that decides it. The
feature has no procedure and no table: it follows [guest activity](../services/guest-activity.md),
which looks at every running guest every 2 seconds.

## What counts as use

The first line that fits wins, and its word is what `imps.explain` shows.

| Word                             | The imp is in use when                           | Known from                             |
| -------------------------------- | ------------------------------------------------ | -------------------------------------- |
| `hold`                           | a lease or a hold is live                        | `imp.awakeUntilMs`                     |
| `exec`, `proxy`, `ssh`, `tunnel` | a connection through impd is open                | `imp.uses`                             |
| `tcp`                            | the guest has a TCP connection open              | the guest's answer                     |
| `cpu`                            | it used over 10% of one core since the last look | the host's figure, compared for one VM |

- A use writes `lastActiveAtMs`. The imp sleeps once that is 60 seconds old. Both numbers are
  settings of the host.
- A listener that waits for reverse forwards is no use. A connection that it relays is one.
- The first look at a VM has nothing to compare its CPU figure with, so CPU doesn't count then.

## The code

```ts
export interface IdleSleepNeeds {
  readonly imps: Pick<Imps, 'tryWithImp' | 'writeImp'>;
  readonly transact: Core['transact'];
  readonly nowMs: () => number;
  readonly idleAfterMs: number;
  readonly busyCpuPercent: number;
}

export type AwakeReason = 'hold' | UseKind | 'tcp' | 'cpu';

export interface IdleSleep extends Feature {
  readonly follow: FollowGuest;

  // for imps.explain: why the last look left it awake
  readonly readAwake: (imp: Imp) => { readonly because: AwakeReason | Refused | null } | null;
}
```

```ts
const follow: FollowGuest = async (imp, seen) => {
  if (seen.kind === 'skipped') {
    return; // somebody has the imp, so this look says nothing
  }

  const nowMs = needs.nowMs();
  const cpuPercent = compareCpu(imp, seen.cpuMs, nowMs); // null for the first look at this VM
  const because = findUse(imp, seen, cpuPercent, nowMs); // the first line of the table that fits

  remember(imp, because);

  if (because !== null) {
    await needs.transact((trx) =>
      needs.imps.writeImp(trx, { id: imp.id, by: 'impd' }, { lastActiveAtMs: nowMs }),
    );

    return;
  }

  if (nowMs - imp.lastActiveAtMs < needs.idleAfterMs) {
    return;
  }

  const slept = await needs.imps.tryWithImp(
    { id: imp.id, by: 'impd' },
    async (held) =>
      held.imp.vmID === imp.vmID && held.imp.lastActiveAtMs === imp.lastActiveAtMs
        ? held.sleep({ how: 'ifUnused', why: 'idle' })
        : null, // used since the look
  );

  if (isRefused(slept)) {
    remember(imp, slept); // the next look tries again
  }
};
```

- **It only tries.** When somebody has the imp or waits for it, `tryWithImp` answers `BUSY`, and the
  imp is plainly in use.
- **A use that opens after the look wins.** The core counts it before anything else, and `ifUnused`
  refuses for an open use. A request that opened and ended in between moved `lastActiveAtMs`.
- **A lease that lands after the look wins too:** the core refuses `ifUnused` before `awakeUntilMs`,
  which [leases](./leases.md) writes. Reading that time first keeps the clock of a held imp fresh.
  Without it, a held imp would sleep the moment its hold ends.
- **Claimed and hidden imps never get here.** The guest activity service answers `skipped` for a
  claimed one and doesn't list a hidden one, so no image build falls asleep.

## A guest that gives no answer

`silent` brings no count of TCP connections, so `findUse` can't answer `tcp`. It is no use by
itself. An imp whose guest answers `tcp` at one look and then falls silent has a fresh
`lastActiveAtMs`, so it sleeps only after 60 seconds with no sign of use at all. One late answer
never puts it to sleep.

A guest that is stuck and idle may therefore sleep before the [watchdog](./watchdog.md) reports it.
It frees its memory, and the watchdog starts to count again when something wakes it.

## What can arrive in the middle

| Event                              | Outcome                                                              |
| ---------------------------------- | -------------------------------------------------------------------- |
| impd is killed during the sleep    | the core [finishes the sleep or resumes the guest](../core/life.md)  |
| impd restarts                      | `lastActiveAtMs` is on the row; the first look has no CPU figure     |
| a request arrives during the sleep | it has counted its use, waits for the turn, and wakes the imp        |
| the disk is full                   | `DISK_FULL`; the guest runs on, and `imps.explain` gives the refusal |
| work of the imp is parked          | `PARKED`, shown in the same way                                      |
| a stop, removal or cold restart    | the look saw another `vmID`, so nothing happens                      |

Nothing here is stored or can be cancelled. After a restart that took longer than 60 seconds, an imp
that was busy only on its CPU may sleep at the first look. Its work goes on when it wakes.

## Where it strains

The core keeps a proxied imp's `lastRequestAtMs` when a request opens and when it ends. While a
WebSocket stays open, that time stands still on the row. The [imps API](./imps-api.md) shows "now"
for an imp with an open `proxy` use, so readers see what they see today. After a kill, the row has
the time at which the connection opened.

## Today's behaviour

| Behaviour                                                   | Here                                           | Held by, in `idle-loop.test.ts` and `check-idle.test.ts`                                  |
| ----------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| the order of the signs, and both limits                     | kept                                           | "it sleeps an imp that has been quiet for the timeout", "it ignores a first CPU sample"   |
| an imp that is held keeps its clock fresh                   | kept, through `awakeUntilMs`                   | "it sleeps an idle imp once the earlier of its leases has ended"                          |
| a silent guest counts as one with no TCP connection         | kept, now on purpose                           | the builder writes "it sleeps a silent guest only after the whole time without a sign"    |
| an open proxied connection keeps the last request fresh     | kept in what readers see, no longer on the row | "it moves the last request time while a proxied WebSocket stays open with no new request" |
| the loop also fills the sessions, the logs and the watchdog | dropped: guest activity does it                | that page                                                                                 |
| nobody can ask why an imp stays awake                       | changed: `readAwake`                           | the builder writes "it says what keeps an imp awake"                                      |

## Builder decides

- how the last CPU figure and the last reason are kept, as long as both are dropped with their VM

## Designer's calls and assumptions

- One idle time serves the whole host, as now. A time for each imp would be a row of this feature
  with a part, and no change to the core.
- **Assumed:** the core waits until a guest is old enough to sleep safely, 1.5 seconds today, and
  gives way when a use opens in that wait. Check it before the switch: a guest that sleeps too young
  can wake with a clock that stands still.

## Done when

- [ ] "it sleeps an imp 60 s after its last use, and not before"
- [ ] "it gives way to a request that opened after the look", and to a lease
- [ ] "it compares CPU figures of one VM alone"
- [ ] "it sleeps a silent guest only after the whole time without a sign"
- [ ] "it tries again at the next look after a full disk, and says so in explain"
- [ ] "it keeps an imp awake for a relayed connection, and not for its listener"
- [ ] End to end on real Firecracker: an imp with a quiet WebSocket stays awake, and sleeps after it
      closes.
