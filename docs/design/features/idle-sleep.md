# Putting an unused imp to sleep

An imp that nobody uses for 60 seconds goes to sleep and gives its memory back. Nobody has to ask
for it, and the next request wakes the imp. This feature decides when. It has no procedure and no
table. It follows [guest activity](../services/guest-activity.md), which looks at every running
guest every 2 seconds, and it gives `imps.explain` the reason why an imp is awake.

## What counts as use

The first line that fits wins, and `imps.explain` shows its word.

| Word                              | The imp is in use when                                | Known from                             |
| --------------------------------- | ----------------------------------------------------- | -------------------------------------- |
| `hold`                            | a lease or a hold is live                             | `imp.awakeUntilMs`                     |
| the opener's word, such as `exec` | a connection through impd is open                     | `imp.uses`                             |
| `tcp`                             | the guest has a TCP connection open                   | the guest's answer                     |
| `cpu`                             | it used more than 10% of one core since the last look | the host's figure, compared for one VM |

- An imp in use gets a new `lastActiveAtMs` at each look, beside
  [what the core writes](../core/holding-an-imp.md#when-an-imp-was-last-used). The imp sleeps 60
  seconds after its last sign of use, which is the later of `lastActiveAtMs` and `lastRequestAtMs`.
  The 60 seconds and the 10% are the host's settings, `IMP_IDLE_TIMEOUT_S` and
  `IMP_IDLE_CPU_PERCENT`.
- A listener that waits for reverse forwards doesn't count as use. A connection that it relays does.
- The first look at a VM has nothing to compare its CPU figure with, so CPU doesn't count then.

## The code

```ts
export interface IdleSleepDeps {
  readonly imps: Pick<Imps, 'tryWithImp' | 'writeImp'>;
  readonly transact: Core['transact'];
  readonly nowMs: () => number;
  readonly log: Log;
  readonly idleAfterMs: number;
  readonly busyCpuPercent: number;
}

// "hold", "tcp", "cpu", or the word under which an open use is counted
export type AwakeWord = string;

export interface IdleSleep extends Feature, Pick<ApiPart, 'explainAwake'> {
  // the last of the followers of guest activity
  readonly follow: FollowGuest;
}
```

```ts
const readLastUseMs = (imp: Imp) => Math.max(imp.lastActiveAtMs, imp.lastRequestAtMs ?? 0);

const follow: FollowGuest = async (imp, seen) => {
  if (seen.kind === 'skipped') {
    return; // somebody has the imp, so this look says nothing
  }

  const nowMs = deps.nowMs();
  const cpuPercent = compareCpu(imp, seen.cpuMs, nowMs); // null for the first look at this VM
  const word = findUse(imp, seen, cpuPercent, nowMs); // the first line of the table that fits

  remember(imp, word);

  if (word !== null) {
    await deps.transact((trx) =>
      deps.imps.writeImp(trx, { id: imp.id, by: 'impd' }, { lastActiveAtMs: nowMs }),
    );

    return;
  }

  if (nowMs - readLastUseMs(imp) < deps.idleAfterMs) {
    return;
  }

  const slept = await deps.imps.tryWithImp(
    { id: imp.id, by: 'impd' },
    async (held) =>
      held.imp.vmID === imp.vmID && readLastUseMs(held.imp) === readLastUseMs(imp)
        ? held.sleep({ how: 'ifUnused', why: 'idle' })
        : null, // used since the look
  );

  if (isRefused(slept)) {
    remember(imp, slept); // the next look tries again
  }
};
```

- **It only tries.** When somebody has the imp or waits for it, `tryWithImp` answers `BUSY`, and the
  imp is in use.
- **A use that opens after the look wins.** The core counts it before anything else, and `ifUnused`
  refuses for an open use. One that opened and ended in between moved `lastActiveAtMs`.
- **A lease that lands after the look wins too:** the core refuses `ifUnused` before `awakeUntilMs`,
  which [leases](./leases.md) writes. `findUse` reads that time first, so a held imp keeps a fresh
  `lastActiveAtMs` and doesn't sleep the moment its hold ends.
- **Claimed and hidden imps are left out.** Guest activity answers `skipped` for a claimed one and
  doesn't look at a hidden one.

## Why it is awake

```ts
const explainAwake: ApiPart['explainAwake'] = async (imp) => {
  if (imp.state !== 'running') {
    return null;
  }

  const last = recall(imp); // what "remember" kept for this vmID

  if (isRefused(last)) {
    return { because: last.code, message: last.message };
  }

  return last === null
    ? { because: 'recent', message: describeRecent(imp, deps.idleAfterMs) }
    : { because: last, message: describeUse(last, imp) };
};
```

`recent` means that no sign shows a use, but the imp hasn't been quiet for the whole time. A
refusal, such as `DISK_FULL`, is why an imp that should sleep doesn't.

## A guest that gives no answer

`silent` brings no count of TCP connections, so `findUse` can't answer `tcp`. Silence by itself
doesn't count as use. An imp whose guest answers `tcp` at one look and then falls silent has a fresh
`lastActiveAtMs`, so it sleeps only after 60 seconds with no sign of use at all. One late answer
never puts it to sleep.

A guest that is stuck and idle may therefore sleep before the [watchdog](./watchdog.md) reports it.
The sleep frees its memory, and the watchdog starts to count again when something wakes it.

## What can arrive in the middle

| Event                              | Outcome                                                              |
| ---------------------------------- | -------------------------------------------------------------------- |
| impd is killed during the sleep    | the core [finishes the sleep or resumes the guest](../core/life.md)  |
| impd restarts                      | both times are on the row; the first look has no CPU figure          |
| a request arrives during the sleep | it has counted its use, waits for the turn, and wakes the imp        |
| the disk is full                   | `DISK_FULL`; the guest runs on, and `imps.explain` gives the refusal |
| work of the imp is parked          | `PARKED`, shown in the same way                                      |
| a stop, removal or cold restart    | the look saw another `vmID`, so nothing happens                      |

Nothing here is stored or can be cancelled. After a restart that took longer than 60 seconds, an imp
whose only use was its CPU may sleep at the first look. Its work goes on when it wakes.

While a WebSocket stays open, `lastRequestAtMs` stands still on the row. The
[imps API](./imps-api.md) shows "now" for an imp with an open `proxy` use.

## Today's behaviour

| Behaviour                                                   | Here                                           | Held by, in `idle-loop.test.ts` and `check-idle.test.ts`                                  |
| ----------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| the order of the signs, and both limits                     | kept                                           | "it sleeps an imp that has been quiet for the timeout", "it ignores a first CPU sample"   |
| an imp that is held keeps its clock fresh                   | kept, through `awakeUntilMs`                   | "it sleeps an idle imp once the earlier of its leases has ended"                          |
| a silent guest counts as one with no TCP connection         | kept, now on purpose                           | the builder writes "it sleeps a silent guest only after the whole time without a sign"    |
| an open proxied connection keeps the last request fresh     | kept in what readers see, no longer on the row | "it moves the last request time while a proxied WebSocket stays open with no new request" |
| the loop also fills the sessions, the logs and the watchdog | dropped: guest activity does it                | that page                                                                                 |
| nobody can ask why an imp stays awake                       | changed: `explainAwake`                        | the builder writes "it says what keeps an imp awake"                                      |

## Builder decides

- how the last CPU figure and the last reason are kept, as long as both are dropped with their VM
- the wording of each reason

## Designer's calls and assumptions

- One idle time serves the whole host, as now.
- A guest that just booted sleeps no sooner than [the core lets it](../core/life.md#a-young-guest).

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [ ] "it sleeps an imp 60 s after its last use, and not before", for a use of each kind
- [ ] "it gives way to a request that opened after the look", and to one that also ended, and to a
      lease
- [ ] "it compares CPU figures of one VM alone"
- [ ] "it sleeps a silent guest only after the whole time without a sign"
- [ ] "it tries again at the next look after a full disk, and says so in explain"
- [ ] "it says what keeps an imp awake", for each word of the table and for `recent`
- [x] A relayed connection keeps an imp awake, and its listener does not:
      `it keeps an imp awake while a relay of a reverse forward is open, and not for its listener`
      in `imp-ops/idle/idle-loop.test.ts`
- [ ] End to end on real Firecracker: an imp with a quiet WebSocket stays awake, and sleeps after it
      closes.
