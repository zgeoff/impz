# Keeping an imp awake for a caller

How does a caller keep an imp awake, and what does that promise?

A build agent that works in an imp for an hour is quiet for minutes at a time. With a lease, the imp
doesn't sleep under it, and nobody stops the imp by accident. With a hold, a person says "leave it
on for the evening", and can still stop it whenever they like.

|                                         | A lease                         | A hold                                 |
| --------------------------------------- | ------------------------------- | -------------------------------------- |
| lasts                                   | 10 s to 1 h, and can be renewed | as long as asked                       |
| one for each                            | imp, holder and label           | imp and holder, under the label `hold` |
| idle sleep, or a sleep to make room     | refused                         | refused                                |
| a stop or sleep that somebody asked for | refused with `LEASED`           | goes ahead, and the hold stays         |
| the same, by force                      | goes ahead, and ends the lease  | goes ahead, and the hold stays         |

The [overview](../overview.md#writing-a-feature) shows this feature cut to one call. This page is
the sketch of all of it.

## The calls

```ts
await client.leases.acquire({ name: 'web', label: 'nightly-build', ttlSeconds: 600 }); // wakes it
await client.leases.renew({ name: 'web', label: 'nightly-build', ttlSeconds: 600 }); // never wakes it
await client.leases.release({ name: 'web', label: 'nightly-build' }); // { released: true }
await client.leases.list({ name: 'web' }); // those that the caller may see
await client.imps.hold({ name: 'web', seconds: 14_400 }); // { until }, and 0 lets go
```

Each answers with its result and makes no
[operation](../core/public-api.md#which-calls-answer-when). The start inside an acquire or a hold is
the core's own stored work.

## What it stores

```ts
export interface LeaseRow {
  readonly impID: ImpID;
  readonly holder: string; // the stored form of a principal; "legacy" for a hold from before leases
  readonly label: string;
  readonly display: string;
  readonly untilMs: number | null; // null: no end, from an older impd
  readonly createdAtMs: number;
}

interface LeaseTables {
  readonly own: Record<never, never>;
  readonly perImp: { readonly imp_leases: LeaseRow }; // key: impID, holder, label
}

export interface LeaseNeeds {
  readonly imps: Pick<Imps, 'withImp' | 'writeImp'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly appendEvent: Core['events']['append'];
  readonly nowMs: () => number;
}

export interface Leases extends Feature {
  // for views of imps
  readonly listLive: (ids: readonly ImpID[] | 'all') => Promise<readonly LeaseRow[]>;
}
```

The table is `'stays'`: no fork, move or backup brings a lease. The feature's part says only what a
move leaves behind: it reads the live rows, and its rules are `silent` for a fork and a backup and
`drop` for a move.

Each write also sets `awakeUntilMs` on the imp to the latest end of the live rows, in the same
commit. Idle sleep, host memory and the API's "held until" read that one time, and none of them
knows a lease. A row with no end counts as the largest time.

## Acquire, renew, release

```ts
const acquire = (id: ImpID, by: Check, wanted: Omit<LeaseRow, 'impID' | 'createdAtMs'>) =>
  needs.imps.withImp({ id, by }, async (held) => {
    const guest = await held.start(); // returns at once when the imp runs

    return isRefused(guest) ? guest : writeLease(id, by, wanted);
  });

const writeLease = (id: ImpID, by: Check, wanted: Omit<LeaseRow, 'impID' | 'createdAtMs'>) =>
  needs.transact(async (trx) => {
    const nowMs = needs.nowMs();
    const imp = await needs.imps.writeImp(trx, { id, by }, { lastActiveAtMs: nowMs });

    if (isRefused(imp)) {
      return imp;
    }

    const live = await readLive(trx, id, wanted.holder, wanted.label);
    const row = {
      ...wanted,
      holder: live?.holder ?? wanted.holder,
      untilMs: pickLaterEnd(live, wanted.untilMs),
      createdAtMs: live?.createdAtMs ?? nowMs,
    };

    await removeEnded(trx, imp);
    await tables.putFor(trx, imp, 'imp_leases', row);
    await writeAwakeUntil(trx, id); // the latest end of the live rows, on the imp
    await needs.appendEvent(trx, { kind: 'held', impID: id, body: {} });

    return row;
  });
```

- Every write of a lease takes the imp's turn. So the set of leases can't change between the moment
  a stop reads it and the commit that ends it.
- A renewal changes only the end, wakes nothing and logs no event. It answers `LEASE_NOT_HELD` when
  the lease has ended, by itself or by force. The holder then knows that the guest may have stopped
  in between.
- An acquire or a renewal never brings the end of a lease forward. A second hold may.
- A caller whose identity isn't stable, such as the root token of a script, is refused with the
  words that the [access service](../services/access.md) gives.
- `hold` with 0 seconds releases the caller's own hold and a `legacy` one. It logs an event even
  when there was none.
- A lease with the label `hold` is refused.
- Rows that have ended count for nothing. The next write for that imp removes them.
- Match the holder by the ID inside the stored string, so a row from an older impd still belongs to
  the same caller. A new token with an old token's name is another holder.

## What refuses a stop

```ts
const beforeStop: Hooks['beforeStop'] = async (imp, stop) => {
  if (stop.how === 'shutdown' || stop.how === 'restart' || stop.to === 'gone') {
    return null; // leases outlast a restart of impd or of the guest, and go with an imp that goes
  }

  const live = await listLive([imp.id]);
  const leases = live.filter((row) => row.label !== 'hold' && row.holder !== 'legacy');
  const inTheWay = stop.how === 'ifUnused' ? live : leases;

  if (stop.how !== 'forced') {
    return inTheWay.length === 0
      ? null
      : buildRefused('LEASED', `imp ${imp.name} is kept awake`, { impID: imp.id });
  }

  return async (trx, stopped) => {
    for (const { holder, label } of leases) {
      await tables.removeFor(trx, stopped, 'imp_leases', { holder, label });
    }

    if (leases.length > 0) {
      const body = { released: leases.length };
      await needs.appendEvent(trx, { kind: 'released', impID: imp.id, body });
      await writeAwakeUntil(trx, imp.id); // what the holds still ask for
    }
  };
};
```

When a forced stop fails, its rows never commit, so the leases stand.

## Where it strains

- **Naming the holders.** A caller sees its own leases by name and the others as a count, and the
  host's managers see all. The hook doesn't know who asked for the stop. So the refusal names only
  the imp, and this feature declares `refusals: { LEASED }`: a function that the
  [API server](../core/public-api.md#what-a-part-gives-the-server) calls with the refusal and the
  caller, and that fills in what this caller may see.
- **`hold` answers with its end** where it gave the whole imp. The view of an imp belongs to the
  [imps API](./imps-api.md), which itself asks this feature for leases.

## What can arrive in the middle

| Event                              | Outcome                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| impd dies during an acquire        | the core finishes or undoes the start; there is no lease, and a repeat makes it  |
| impd dies during a forced stop     | the core asks the hook again, and the leases end with the new state              |
| impd restarts, or the host reboots | the rows stay; nothing wakes the imp for them                                    |
| the caller leaves                  | the acquire goes on; a lease that nobody renews ends within the hour             |
| the start is refused               | the refusal is the answer, such as `RAM_BUDGET_EXCEEDED`, and nothing is written |
| the token goes while it waits      | the check inside the write refuses, and nothing is written                       |
| the imp is claimed, as by a move   | every write is refused in the claim's words; the leases go with the source copy  |
| a cold restart, a rollback         | the leases stay, and the imp boots again at once                                 |

## Today's behaviour

| Behaviour                                     | Here                                                            | Held by, in `imp-leases.test.ts`                                                                                     |
| --------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| a lease refuses an asked stop, a hold doesn't | kept                                                            | "it refuses the owner’s stop of a leased imp with LEASED naming its lease", "it stops a held imp and keeps the hold" |
| a renewal never shortens and never wakes      | kept                                                            | "it never shortens a lease on a renew with a shorter ttl"                                                            |
| a shutdown keeps leases                       | kept                                                            | "it sleeps a leased imp in the shutdown pass and keeps its lease"                                                    |
| a failed forced sleep keeps the leases        | kept, now by the commit itself                                  | "it keeps the leases and emits no release when a forced sleep fails"                                                 |
| a hold is written before the wake             | changed: after the start, as a lease. A failed wake leaves none | the builder writes "it leaves no hold when the wake is refused"                                                      |
| a watchdog restart keeps the leases           | kept, and so does a checkpoint restore                          | the builder writes "it keeps the leases of an imp that restarts"                                                     |
| a hold answers with the whole imp             | changed: with its end                                           | the builder writes "it answers a hold with its end"                                                                  |

## Builder decides

- whether the tie between a holder and the stored string is a function here or in the access service
- the wording of refusals, and how a list is ordered

## Designer's calls and assumptions

- The end of the leases is on the imp's row as well as in the rows of this feature. Turned down:
  idle sleep and host memory asking this feature, which would join three parts for one time.

## Done when

- [ ] "it writes no lease when the start is refused"
- [ ] "it refuses idle sleep for a hold, and lets an asked stop through"
- [ ] "it ends the leases and keeps the holds in the commit of a forced stop", also with a kill
      between the stop and its commit
- [ ] "it answers LEASE_NOT_HELD to a renewal after a forced stop"
- [ ] "it shows a caller its own leases in LEASED, and counts the others"
- [ ] "it matches a lease that an older impd stored to the same holder"
- [ ] "it brings no lease along in a fork, a move or a backup", and the answer of a move names them
- [ ] "it keeps the time on the imp equal to the latest live row" after each call and each kind of
      stop
