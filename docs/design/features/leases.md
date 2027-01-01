# Keeping an imp awake for a caller

Use this migration plan to check the transfer of leases. Maintain current behaviour only in
[the Leases design](../../../services/daemon/src/features/leases/DESIGN.md).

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
| `leases.list`    | `exec` | live leases, filtered by `name` and `label` when given | `NOT_FOUND`, `FORBIDDEN`                 |
| `imps.hold`      | `exec` | the whole imp, from `call.showImp`                     | `FORBIDDEN`, and each refusal of a start |

- Callers receive `{ name, owner: { principal, display, label }, until }`. The end is a `Date` or
  null for a hold with no end. Keep the
  [lease schemas](../../../services/daemon/src/features/leases/lease-schema.ts).
- Keep the [label rules](../../../services/daemon/src/features/leases/public.ts). A label has 1 to
  64 ASCII letters, digits, `_`, `.`, `:` or `-`. Only acquire and renew refuse `hold`. Callers can
  list holds and release their own with `leases.release`.
- Use the [filtered list rule](../core/public-api.md#answering-it). When the caller gives a name,
  resolve it once. Return `NOT_FOUND` for a hidden claim before checking placement. Call
  `access.decideImp` on the resolved imp or, for a miss,
  `{ name, project, labels: {}, owner: null }` using the requested name and project or an empty name
  for an unknown ID. Check `{ scope: 'read' }` first and return `NOT_FOUND` on denial. Then check
  `{ scope: 'exec' }` and return `FORBIDDEN` on denial. Return `NOT_FOUND` for a remaining miss.
  Filter by the resolved ID.
- With or without a name, list only the caller's leases on visible imps where the caller has `exec`.
  A host manager sees every holder on those imps. Recheck the credential after reading the leases
  and filter with its current rights and the same imp placements.
- For the four writes, keep the
  [holder check](../../../services/daemon/src/features/leases/create-leases.ts). Before taking the
  turn, return `FORBIDDEN` if the caller's `canOwn` is false. They can still list leases.
- Each call answers with its result and makes no
  [operation](../core/public-api.md#which-calls-answer-when). The core owns the start inside an
  acquire or a hold.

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

export interface LeaseDeps {
  readonly imps: Pick<Imps, 'withImp' | 'writeImp' | 'listImps' | 'readImp'>;
  readonly access: Pick<Access, 'decideImp' | 'checkHost' | 'canSee'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly appendEvent: Core['events']['append'];
  readonly nowMs: () => number;
  readonly log: Log;
}
```

- Keep the
  [existing table](../../../services/daemon/src/platform/db/migrations/migration-013-add-imp-leases.ts).
  Map `imp_id`, `principal`, `until` and `created_at` to `impID`, `holder`, `untilMs` and
  `createdAtMs`. Keep `imps.hold_until` for `awakeUntilMs`. For an unbounded hold, use the
  [last valid date](../../../services/daemon/src/core/write-imp/create-imp-writer.ts) in that column
  while older readers still turn it into a `Date`. The lease row keeps the exact end or null.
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
const acquireLease = async (call: Call, input: LeaseInput) => {
  const holder = checkHolder(call.caller);

  if (isRefused(holder)) {
    return holder;
  }

  return deps.imps.withImp({ id: call.impID, by: call.by }, async (held) => {
    if (held.parked) {
      return held.parked;
    }

    const activity = await markActive(call);

    if (isRefused(activity)) {
      return activity;
    }

    const guest = await held.start();

    if (isRefused(guest)) {
      return guest;
    }

    return deps.transact(async (trx) => {
      const imp = await deps.imps.writeImp(trx, { id: call.impID, by: call.by }, {});

      if (isRefused(imp)) {
        return imp;
      }

      const nowMs = deps.nowMs();
      const untilMs = nowMs + input.ttlSeconds * 1000;
      const row = await writeLease(trx, imp, holder, input.label, nowMs, untilMs);
      await writeAwakeUntil(trx, imp);
      await deps.appendEvent(trx, { kind: 'held', impID: imp.id, body: {} });

      return toApiLease(imp.name, row);
    });
  });
};
```

- Every writer takes the imp's turn and returns `held.parked` when present, before any write. A
  caller can't renew between a forced stop and its
  [completion](../core/life.md#the-hooks-around-a-change).
- Keep the [order of the writes](../../../services/daemon/src/features/leases/create-leases.ts). For
  an acquire, record activity before the wake. Start the duration after the wake, even when the
  caller waited longer than the duration. For a positive hold, start the duration when writing the
  hold, then record activity before the wake. Renewal and release leave activity alone.
- A renewal changes the end and the display name, wakes nothing and logs no event. When the lease
  has ended, by itself or by force, it answers `LEASE_NOT_HELD`. The holder then knows that the
  guest may have stopped in between.
- An acquire or a renewal never brings the end of a lease forward. A second hold may.
- A release logs `held`, because the imp's time changed. One that finds no lease answers
  `{ released: false }` and logs nothing.
- `hold` writes its row first and then starts the imp, in one turn. When the start is refused, the
  refusal is the answer and the hold stays, so the imp stays awake from its next start on.
- `hold` with 0 seconds wakes nothing. It releases the caller's own hold and a `legacy` one, and
  logs an event even when there was none.
- Rows that have ended don't count. The next write for that imp removes them.
- Keep a live row's stored principal and creation time. For a new row use `toLegacyPrincipal`.
  Return the stored principal and the holder's lease display name. A new token with an old token's
  name is another holder.
- Release every matching stored form. Only `imps.hold` with zero seconds also removes a legacy hold.

Use one ownership check for listing, `splitLeases` (including refusal summaries) and all four
writes. The migrated holder `legacy` belongs to nobody, even a caller named `service:legacy`.

```ts
const isHeldBy = (stored: string, { principal }: Caller) =>
  principal.canOwn && stored !== 'legacy' && toPrincipalSub(stored) === principal.id.sub;
```

## What refuses a stop

```ts
const beforeStop: Hooks['beforeStop'] = async (imp, stop) => {
  if (stop.how === 'shutdown' || stop.how === 'restart' || stop.to === 'gone') {
    return null; // leases outlast a restart of impd or of the guest, and go with an imp that goes
  }

  if (stop.how !== 'forced') {
    const leases = await listBlocking(imp.id);

    return leases.length === 0 ? null : buildLeased(imp, leases);
  }

  return async (trx, stopped) => {
    const leases = await listBlocking(imp.id, trx);

    for (const { holder, label } of leases) {
      await tables.removeFor(trx, stopped, 'imp_leases', { holder, label });
    }

    await removeEnded(trx, stopped);
    await writeAwakeUntil(trx, stopped);

    if (leases.length > 0) {
      const body = { released: leases.length };
      await deps.appendEvent(trx, { kind: 'released', impID: imp.id, body });
    }
  };
};

const hooks: Hooks = { beforeStop, requiredStopRows: 'forced' };
```

- [Count only live rows](../../../services/daemon/src/features/leases/create-lease-store.ts) whose
  label differs from `hold` and whose holder differs from `legacy`. For a forced stop, count them
  when committing the stop. A lease that expired during the stop ends on its own and adds nothing to
  the `released` event.
- For `ifUnused`, the [core checks the awake deadline](../core/life.md) before a sleep. This
  protects holds too. A caller who asks for a stop, a sleep or a move that stops a running imp can
  proceed despite a hold. Route
  [a stop](../../../services/daemon/src/core/life/stop/create-stops.ts),
  [a sleep](../../../services/daemon/src/core/life/create-imp-commands.ts) and
  [a move](../../../services/daemon/src/features/moves/tickets/create-sender.ts) through the same
  hook.
- When the VM fails to stop, the leases stand. After a stop commits, log the number of leases it
  ended, if any.
- Stopping an already stopped imp or sleeping an already sleeping imp leaves its leases alone, even
  by force.
- `writeAwakeUntil` gives `writeImp` the proof of its transaction, so it also works for a claimed
  imp whose owner stops it.

## Who sees which lease

Both answers use one function, `splitLeases(rows, caller)`. It gives `{ leases, otherCount }`: the
caller's own leases in full and the number of the others, or every lease for a caller that manages
the host.

- `impFields` has the name `leases`, and reads the live rows of all imps in one query.
- `hookCodes` is `{ stop: ['LEASED'] }`, so each call that may stop an imp has the code.
- Keep the [refusal snapshot](../../../services/daemon/src/features/leases/create-leases.ts). In
  `buildLeased`, save the imp name and the blocking rows privately with the refusal. Give logs and
  callers the same message without any holder names. The public data starts as
  `{ leases: [], otherCount: count }`.
- In `refusals.LEASED`, apply `splitLeases` to the saved rows. Never query the live rows again. A
  hold, a later acquisition or an expiry between the stop and the answer cannot change who blocked
  it. Send only the resulting summary, with each visible end as a `Date` or null.

## What can arrive in the middle

| Event                              | Outcome                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| impd dies before the lease commits | a retry acquires the lease even if the start finished                            |
| impd dies during a forced stop     | the core asks the hook again, and the leases end with the new state              |
| impd restarts, or the host reboots | the rows stay; nothing wakes the imp for them                                    |
| the caller leaves                  | the acquire goes on; a lease that nobody renews ends within the hour             |
| the start is refused               | the refusal is the answer, such as `RAM_BUDGET_EXCEEDED`; only a hold is written |
| the token goes while it waits      | the write check refuses and keeps any earlier activity update or hold            |
| the imp is claimed, as by a move   | every write is refused in the claim's words; leases stay on the source           |
| a cold restart, a rollback         | the leases stay, and the imp boots again at once                                 |

## Today's behaviour

| Behaviour                                     | Here                                   | Held by, in `create-leases.test.ts`                                                                                  |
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

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] A list by name or by ID answers `NOT_FOUND` for a hidden imp, even to a caller who may read
      and exec, and a list without a name omits it:
      `it hides a claimed imp from a host manager by ID and name and in unfiltered lists` in
      `features/leases/create-leases.test.ts`

- [x] No lease is written when the start is refused:
      `it names only the protected imps the caller may manage in a RAM refusal` in
      `features/leases/create-leases.test.ts`
- [x] The caller gets ten seconds after a wake that took twelve seconds:
      `it gives the caller ten seconds after a wake that took twelve seconds` in
      `features/leases/create-leases.test.ts`
- [x] A caller lists and releases a hold, and can neither acquire nor renew one as a lease:
      `it returns the joined imp after setting a hold and lets the caller release the hold by label`,
      `it refuses to renew a hold by label` and `it refuses a lease with the label hold` in
      `features/leases/create-leases.test.ts`
- [x] A list by imp ID answers `NOT_FOUND` for a hidden imp, even to a host's manager, and
      `FORBIDDEN` to a caller who sees the imp and has no exec on it:
      `it hides a claimed imp from a host manager by ID and name and in unfiltered lists` and
      `it refuses the lease list on a visible imp outside the caller’s exec grants` in
      `features/leases/create-leases.test.ts`
- [x] Only the leases that blocked the stop are shown, even after a release and another acquire:
      `it gives only counts in the refusal and tailors the original blockers after a release and another acquire`
      in `features/leases/create-lease-store.test.ts`
- [x] "it refuses idle sleep for a hold, and lets an asked stop through":
      `it keeps an idle imp awake for a live hold, and lets it sleep after hold 0` and
      `it stops a held imp and keeps the hold` in `features/leases/create-leases.test.ts`
- [x] The commit of a forced stop ends the leases and keeps the holds, also with a kill between the
      stop and its commit:
      `it commits lease cleanup once when a forced $command is interrupted $moment` in
      `features/leases/create-leases.test.ts`
- [x] A throw after lease deletion and a kill during commit each leave one `released` event after
      recovery. A renewal gets `PARKED` while recovery is parked:
      `it retries a forced $command after $moment fails, and publishes the release once`,
      `it commits lease cleanup once when a forced $command is interrupted $moment` and
      `it refuses a renew with PARKED while a forced stop waits for its recovery` in
      `features/leases/create-leases.test.ts`
- [x] A renewal after a forced sleep is answered with `LEASE_NOT_HELD`:
      `it refuses a renew of a lease a forced %s ended` in `features/leases/create-leases.test.ts`
- [x] The same after a forced stop: the same test
- [x] "it shows a caller its own leases in LEASED, and counts the others", and names every holder to
      one that manages the host: the test of that name and
      `it names every holder in LEASED to a caller that manages the host` in
      `features/leases/create-leases.test.ts`
- [x] A hold past the last date is stored with no end:
      `it stores a hold past the last date with no end and gives older readers a valid date` in
      `features/leases/create-lease-store.test.ts`
- [x] A caller with subject `service:legacy` cannot see or release the migrated hold as its own:
      `it keeps the migrated hold private from a service named legacy` in
      `features/leases/create-leases.test.ts`
- [x] Each stored form of a holder matches the same caller:
      `it maps $title to a principal of this host` in
      `services/access/principal/to-principal-id.test.ts`
- [x] "it brings no lease along in a fork, a move or a backup":
      `it leaves the leases and hold on the source when forking $kind`,
      `it leaves active leases and holds on the original imp when restoring a backup` and
      `it leaves live leases and holds behind when an already sleeping imp moves` in
      `features/leases/create-leases.test.ts`
- [x] The answer of a move reports them:
      `it follows a move to its end, and names the leases and the networks that it left behind, in $form`
      in `apps/cli/src/commands/move-command.test.ts`
- [x] "it keeps the time on the imp equal to the latest live row" after each call and each kind of
      stop: `it keeps the time on the imp equal to the latest live row after $title`,
      `it keeps the time on the imp equal to its hold after an asked %s` and
      `it leaves a time on the imp that is over, and equal to its row, after an idle sleep` in
      `features/leases/create-leases.test.ts`
