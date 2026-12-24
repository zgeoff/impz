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

The [overview](../overview.md#writing-a-feature) shows this feature cut to one call.

## The calls

```ts
await client.leases.acquire({ name: 'web', label: 'nightly-build', ttlSeconds: 600 }); // wakes it
await client.leases.renew({ name: 'web', label: 'nightly-build', ttlSeconds: 600 }); // never wakes it
await client.leases.release({ name: 'web', label: 'nightly-build' }); // { released: true }
await client.leases.list({ name: 'web' }); // those that the caller may see
await client.imps.hold({ name: 'web', seconds: 14_400 }); // the imp; 0 seconds lets go
```

| Procedure        | Needs  | Answers                                                | Codes of its own                         |
| ---------------- | ------ | ------------------------------------------------------ | ---------------------------------------- |
| `leases.acquire` | `exec` | the lease                                              | `FORBIDDEN`, and each refusal of a start |
| `leases.renew`   | `exec` | the lease                                              | `LEASE_NOT_HELD`, `FORBIDDEN`            |
| `leases.release` | `exec` | whether there was one                                  | `FORBIDDEN`                              |
| `leases.list`    | `exec` | live leases, filtered by `name` and `label` when given |                                          |
| `imps.hold`      | `exec` | the whole imp, from `call.showImp`                     | `FORBIDDEN`, and each refusal of a start |

- A lease on the wire is `{ name, owner: { principal, display, label }, until }`.
- A label has 1 to 64 letters, digits, `_`, `.`, `:` or `-`. `leases.*` refuses the label `hold`.
- A list shows the caller's own leases, on the imps where it has `exec`. One that manages the host
  sees every holder.
- Each call answers with its result and makes no
  [operation](../core/public-api.md#which-calls-answer-when). The start inside an acquire or a hold
  is the core's own stored work.
- A caller with `canOwn` false, such as the root token, gets `FORBIDDEN`: "root has no stable
  identity, so it cannot hold a lease; use a token".

## What it stores

```ts
export interface LeaseRow {
  readonly impID: ImpID;
  readonly holder: string; // the stored form of a principal; "legacy" for a hold without a holder
  readonly label: string;
  readonly display: string;
  readonly untilMs: number | null; // null: no end
  readonly createdAtMs: number;
}

interface LeaseTables {
  readonly own: Record<never, never>;
  readonly perImp: { readonly imp_leases: LeaseRow }; // 'stays'; key: impID, holder, label
}

export interface LeaseNeeds {
  readonly imps: Pick<Imps, 'withImp' | 'writeImp' | 'listImps'>;
  readonly access: Pick<Access, 'decideImp' | 'checkHost'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly appendEvent: Core['events']['append'];
  readonly nowMs: () => number;
  readonly log: Log;
}

export type Leases = Feature &
  Pick<ApiPart, 'procedures'> &
  Required<Pick<ApiPart, 'impFields' | 'refusals' | 'hookCodes'>>;
```

- **The time on the imp.** Each write also sets `awakeUntilMs` to the latest end of the live rows,
  or to null, in the same commit. A row with no end counts as the largest safe integer. Idle sleep,
  host memory and the `holdUntil` of the [imps API](./imps-api.md) read that one time, and none of
  them knows a lease.
- **A hold past the last time that a date can hold** is stored with no end.
- **The part.** No copy brings a lease, but a move says that some stayed behind. So the stored value
  of the part `leases` is a number: how many rows are live, holds included. It starts at 0, and its
  `write` does nothing. The rules are `drop` for a move, and `silent` for a fork and a backup.

## Acquire, renew, release

```ts
type WantedLease = Omit<LeaseRow, 'impID' | 'createdAtMs'>;

const acquire = (id: ImpID, by: Check, wanted: WantedLease) =>
  needs.imps.withImp({ id, by }, async (held) => {
    const guest = await held.start(); // returns at once when the imp runs

    return isRefused(guest) ? guest : writeLease(id, by, wanted);
  });

const writeLease = (id: ImpID, by: Check, wanted: WantedLease) =>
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
      untilMs: pickLaterEnd(live, wanted.untilMs), // for a hold, the wanted end
      createdAtMs: live?.createdAtMs ?? nowMs,
    };

    await removeEnded(trx, imp);
    await tables.putFor(trx, imp, 'imp_leases', row);
    await writeAwakeUntil(trx, imp);
    await needs.appendEvent(trx, { kind: 'held', impID: id, body: {} });

    return row;
  });
```

- Every write of a lease takes the imp's turn. So the set of leases can't change between the moment
  a stop reads it and the commit that ends it.
- A renewal changes the end and the display name, wakes nothing and logs no event. It answers
  `LEASE_NOT_HELD` when the lease has ended, by itself or by force. The holder then knows that the
  guest may have stopped in between.
- An acquire or a renewal never brings the end of a lease forward. A second hold may.
- A release logs `held`, because the imp's time changed. One that finds no lease answers
  `{ released: false }` and logs nothing.
- `hold` writes its row first and then starts the imp, in one turn. When the start is refused, the
  refusal is the answer and the hold stays, so the imp keeps awake from its next start on.
- `hold` with 0 seconds wakes nothing. It releases the caller's own hold and a `legacy` one, and
  logs an event even when there was none.
- Rows that have ended count for nothing. The next write for that imp removes them.
- Match the holder by the ID inside the stored string, so each stored form of it belongs to the same
  caller. A new token with an old token's name is another holder.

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
    return inTheWay.length === 0 ? null : buildLeased(imp, inTheWay.length);
  }

  return async (trx, stopped) => {
    for (const { holder, label } of leases) {
      await tables.removeFor(trx, stopped, 'imp_leases', { holder, label });
    }

    if (leases.length > 0) {
      const body = { released: leases.length };
      await needs.appendEvent(trx, { kind: 'released', impID: imp.id, body });
      await writeAwakeUntil(trx, stopped); // what the holds still ask for
    }
  };
};

const buildLeased = (imp: Imp, count: number) =>
  buildRefused('LEASED', `imp ${imp.name} has ${count} lease(s); force ends them`, {
    impID: imp.id,
    leases: [],
    otherCount: count,
  });
```

- When a forced stop fails, its rows never commit, so the leases stand. One that ends leases logs "a
  forced sleep or stop ended 2 lease(s)".
- A stop of an imp that is stopped already answers, and keeps its leases.
- `writeAwakeUntil` gives `writeImp` the proof of its transaction, so it also works for a claimed
  imp whose owner stops it.

## Who sees which lease

Both answers use one function, `splitLeases(rows, caller)`. It gives `{ leases, otherCount }`: the
caller's own leases in full and the number of the others, or every lease for one that manages the
host.

- `impFields` has the name `leases`, and reads the live rows of all imps in one query.
- `hookCodes` is `{ stop: ['LEASED'] }`, so each call that may stop an imp has the code.
- `refusals.LEASED` keeps the text, which is the same for everybody. It reads the live rows of
  `data.impID`, and puts those that this caller may see into `data.leases`. `otherCount` is the rest
  of the count in the refusal. Nobody else builds this data.
- A refusal that no caller reads, such as one in the log, names no holder.

## What can arrive in the middle

| Event                              | Outcome                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| impd dies during an acquire        | the core finishes or undoes the start; there is no lease, and a repeat makes it  |
| impd dies during a forced stop     | the core asks the hook again, and the leases end with the new state              |
| impd restarts, or the host reboots | the rows stay; nothing wakes the imp for them                                    |
| the caller leaves                  | the acquire goes on; a lease that nobody renews ends within the hour             |
| the start is refused               | the refusal is the answer, such as `RAM_BUDGET_EXCEEDED`; only a hold is written |
| the token goes while it waits      | the check inside the write refuses, and nothing is written                       |
| the imp is claimed, as by a move   | every write is refused in the claim's words; the leases go with the source copy  |
| a cold restart, a rollback         | the leases stay, and the imp boots again at once                                 |

## Today's behaviour

| Behaviour                                     | Here                                   | Held by, in `imp-leases.test.ts`                                                                                     |
| --------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| a lease refuses an asked stop, a hold doesn't | kept                                   | "it refuses the owner’s stop of a leased imp with LEASED naming its lease", "it stops a held imp and keeps the hold" |
| a renewal never shortens and never wakes      | kept                                   | "it never shortens a lease on a renew with a shorter ttl"                                                            |
| a shutdown keeps leases                       | kept                                   | "it sleeps a leased imp in the shutdown pass and keeps its lease"                                                    |
| a failed forced sleep keeps the leases        | kept, now by the commit itself         | "it keeps the leases and emits no release when a forced sleep fails"                                                 |
| a hold is written before the wake             | kept                                   | the builder writes "it keeps the hold when the wake is refused"                                                      |
| a watchdog restart keeps the leases           | kept, and so does a checkpoint restore | the builder writes "it keeps the leases of an imp that restarts"                                                     |
| a hold answers with the whole imp             | kept                                   | the builder writes "it answers a hold with the imp"                                                                  |

## Builder decides

- where the function that matches a holder with its stored string lives, and how a list is ordered

## Done when

- [ ] "it writes no lease when the start is refused"
- [ ] "it refuses idle sleep for a hold, and lets an asked stop through"
- [ ] "it ends the leases and keeps the holds in the commit of a forced stop", also with a kill
      between the stop and its commit
- [ ] "it answers LEASE_NOT_HELD to a renewal after a forced stop"
- [ ] "it shows a caller its own leases in LEASED, and counts the others", and names every holder to
      one that manages the host
- [ ] "it stores a hold past the last date with no end"
- [ ] "it matches each stored form of a holder to the same caller"
- [ ] "it brings no lease along in a fork, a move or a backup", and the answer of a move reports
      them
- [ ] "it keeps the time on the imp equal to the latest live row" after each call and each kind of
      stop
