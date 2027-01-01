# Who may touch an imp now, and who may keep it for days

Today, one lock covers most changes to an imp, and some features write beside it. An imp that is
moving, half restored or building an image has a mark of its own for each case. In this design an
imp has three kinds of hold, all in the core: a use, a turn and a claim.

|             | Means                         | Kept in            | Lasts                        | Stops                          |
| ----------- | ----------------------------- | ------------------ | ---------------------------- | ------------------------------ |
| **a use**   | someone is connected          | memory, as a count | as long as the connection    | a sleep with `ifUnused`        |
| **a turn**  | one caller changes the imp    | memory, as a queue | one piece of work            | every other change of its life |
| **a claim** | the imp is kept for one owner | the imp's row      | up to days, through restarts | everyone without the token     |

The core compares tokens and runs the caller's check. It knows no access rule and no feature's name.

## Use an imp

```ts
const guest = await imps.openGuest({ id, by }, { countAs: 'proxy', isRequest: true, mode: 'wake' });
// => { imp, vmID, lease, wokeMs: 84, dial, end }, or a refusal

if (isRefused(guest)) {
  return guest;
}

try {
  await send(await guest.dial());
} finally {
  guest.end(); // lets the count go, once
}
```

| Mode   | On a running, free imp | Otherwise                                                                     |
| ------ | ---------------------- | ----------------------------------------------------------------------------- |
| `wake` | opens at once          | waits for a turn, starts the imp from any state                               |
| `wait` | opens at once          | waits for the change under way, and refuses when the imp doesn't run after it |
| `now`  | opens at once          | refuses                                                                       |

- In each mode the core compares the claim and runs `by` on the row that it reads. When it had to
  start the imp, it runs `by` again before the use opens. On a refusal the imp stays up until it is
  idle.
- The core counts the use before its first wait. An idle sleep that comes later sees the count and
  gives up.
- The core opens a running imp only when, in one synchronous step after the row was read, nobody has
  the turn and no turn has begun since the count. Otherwise the call takes the slow way.
- A stop or a sleep that was `asked` or `forced` doesn't look at uses. The use ends with the VM, and
  `end()` still works. Whoever opened the connection cuts it, except an open web connection of the
  [wake proxy](../services/wake-proxy.md), which may go on after the next wake.
- A client that leaves doesn't stop a wake.
- While stored work of the imp is [parked](./life.md#parked-work), each mode answers `PARKED`.
- With `countAs: null` nothing is counted, for a caller that only looks, such as the poll of running
  guests.
- Uses are lost when impd stops, with the connections that they stand for.
- `countAs` is a word of the opener's own, such as `exec` for commands. The core counts under it and
  never reads it. Clients see the counts, so a feature's word is part of the public API.

### When an imp was last used

The core writes `lastActiveAtMs` when an imp starts, and when a counted use opens and ends. A use
opened with `isRequest` writes `lastRequestAtMs` at the same moments. Idle sleep also writes
`lastActiveAtMs` while an imp is in use, and a lease does when somebody acquires it. Neither time
goes back. An imp is unused since the later of the two.

## Take a turn

```ts
const imp = await imps.withImp({ id, by, signal }, async (held) => {
  return held.stop({ how: 'asked', why: 'the user asked', isGraceful: true });
});
```

`withImp` does these in order, and ends at the first refusal:

1. Wait for the turn. `signal` ends this wait, and nothing after it.
2. Read the imp again, and make its row match its VM. This finishes even when the caller is refused
   next.
3. Compare the claim with `token`. Without the right token, answer with the claim's own refusal.
4. Run `by` on the imp as it is now. `by: 'impd'` skips this.
5. Run the work with `held`. A call on `held` after the work has ended throws.

- `held.claim`, `restore`, `resize` and `remove` run `by` again, first in the transaction that they
  write in. `start`, `stop` and `sleep` don't: a boot that has begun goes on when its caller's token
  goes.
- `tryWithImp` does the same but never waits. It answers `BUSY` when somebody has the turn or waits
  for it.
- `repairImp` does step 2 alone, and only tries for the turn. While somebody has the imp it answers
  with the row as it is. A VM that is gone is written as stopped, with the cause. While a stop is
  parked, leave its state change to the [stop commit](./life.md#the-hooks-around-a-change).

### Never wait for a second imp

Two callers that each hold an imp and wait for the other's never finish. So `withImp`, `createImp`
and `openGuest` throw inside a turn or a transaction, even when the other imp is free. `openGuest`
with `now` works inside a turn, and so does `tryWithImp`, because neither waits. No call that takes
a turn works inside a transaction.

The guard follows the async context, so work that you begin inside a turn and leave to run still
counts as inside until the turn ends. To start work on another imp:

- return from `withImp` first, and then start it;
- or start stored work with `operations.start`, which the core runs outside;
- or do it in a listener of `followImps`, which the core calls outside the turn.

A turn has no time limit. An exec that must have its credentials holds the imp while the broker
works in the guest: it opens a use first, takes the turn, and checks that `held.imp.vmID` is still
the VM that it opened. A guest that hangs there blocks its imp, a forced stop included, until the
limit of the feature that waits. So each feature puts a limit on its own waits.

## Change what an imp is with no turn

`writeImp` changes settings in the caller's transaction. A feature calls it with an empty change to
write rows of its own about the imp.

```ts
await transact(async (trx) => {
  const imp = await imps.writeImp(trx, { id, by }, {}); // changes nothing, only asks

  if (isRefused(imp)) {
    return imp; // moving, gone or not allowed: the transaction rolls back
  }

  await tables.putFor(trx, imp, 'egress_policies', { mode: 'none' });

  return null;
});
```

`writeImp` works while stored work is parked and never waits for boot. If a move claims the imp
first, the core refuses the policy change. If the policy commits first, the move carries it.

### What a write proof allows

- When the core issues a `WritableImp`, it records the exact object, the imp ID and the live
  transaction in private. This includes proofs the core passes to callbacks.
- Each call that takes a proof checks its object identity and the identity of the open `trx` before
  it acts. A copy, a forged proof, a changed ID or another transaction makes the call throw.
- The core expires every proof on commit or rollback. When it sets, replaces or ends a claim, it
  immediately expires every earlier proof for that imp, even within the same transaction. Check at
  the point of use in transaction order, so a pending write can't cross a claim change.
- The caller can use the fresh proof under the new claim, or without a claim when it ends one. With
  `ownerMay: 'remove'`, the caller can only read the returned imp. Every call that takes a proof
  throws on it. The owner uses the token and a turn to remove the imp.
- `putFor` and `removeFor` take the imp ID from the private record. `revokeFor` takes it from its
  separate `id` argument. All three reserve the physical ID column for that value.
- Generate the [column map](../../../services/daemon/src/core/tables/tables.ts) and row types from
  the same definition. At open, reject duplicate physical columns or a missing `impID` mapping on a
  per-imp table. Build SQL assignments and predicates only from the declared logical keys and their
  mappings. Throw before SQL on any unknown key, or on `impID` or its physical name in a per-imp row
  or filter, even if the caller's type hides it.
- At open, the core rejects a table listed in both `own` and `perImp` and keeps its own copy of the
  [table rules](./features-and-wiring.md#tables). Each write checks the table against those rules.
  `put` and `remove` accept only `own` tables. `putFor` and `removeFor` accept only `perImp` tables.
- `revokeFor` checks the live transaction and throws unless this feature registered the table as
  `'right'`. It can only delete rows for the given imp, even with an empty filter.

## Claims

```ts
await held.claim(trx, {
  token: claims.buildToken('leaving/t1'),
  refusal: buildRefused('MOVING', 'web is moving to another host', { retryAfterS: 30 }),
  ownerMay: 'keep', // or 'run', or 'remove'
  isHidden: false, // true: it is not, or not yet, one of this host's imps
});
```

The type is [`Claim`](../../../services/daemon/src/core/write-imp/claim.ts).

| The imp is                    | Owner  | `ownerMay` | `isHidden` | It ends when                                   |
| ----------------------------- | ------ | ---------- | ---------- | ---------------------------------------------- |
| moving away                   | moves  | `keep`     | no         | the move is given up, or handed over           |
| handed over                   | moves  | `remove`   | yes        | the imp is removed                             |
| staged, not yet here          | moves  | `keep`     | yes        | the source says "moved", or the imp is removed |
| a helper that builds an image | images | `run`      | yes        | the imp is removed                             |

A restore from a backup needs no claim, because its imp appears whole.

- With `keep` the owner may copy the imp, change it, stop it and end the claim. Nobody may start it.
- With `remove` nobody changes or ends the claim, its owner included. It is refused while the imp
  has a VM.
- Only `held.claim` claims a free imp, so no boot is under way when the claim lands. A create may
  bring its claim with it.
- Claim first and stop after. A kill between the two leaves an imp that its owner finds. When the
  stop is refused, the owner gives the claim back, and the imp has run all along.
- A claim closes no connection. The stop after it does.
- Idle sleep and host memory have no token, so they pass over a claimed imp. Shutdown is the core's
  own, and [puts it to sleep](./start-and-stop.md#stop) when it has a VM.
- Readers see the claim without its token. The owner finds its key with `Claims.readKey(imp)`.

**After a restart,** the core gives each claimed imp to the `recover` of the feature that claimed
it, once the imp matches its VM. `recover` keeps the claim, ends it or removes the imp.
[Start and stop](./start-and-stop.md#limits-on-a-start) says how long the start waits for it. When
that feature isn't in this impd, the imp stays claimed, and the log says so at every start.

**A token that doesn't fit** gets one of three answers: `NOT_FOUND` when the imp is gone,
`CLAIM_ENDED` when nobody claims it, and `CLAIM_CHANGED` when another claim is there.

**Hidden imps.** Whoever calls `listImps` or `followImps` says `'shown'` or `'all'`. The firewall
and host memory ask for all, because a helper sends packets and uses memory. To a follower of shown
imps, a staged imp that arrives is a new one, with `before: null`, and an imp that is handed over is
a removed one. `readImp` finds a hidden imp, claim included. A caller who reads one gets
`NOT_FOUND`. A caller who may use or change an imp that a move hides gets
[the move's own refusal](../features/moves.md).

## Hard case: an accept that is asked twice

A move ends with one commit on the source, which holds the imp's claim and the ticket's outcome. The
target asks for it, and asks again when an answer is lost.

```ts
const acceptMove = (ticket: string) =>
  core.transact(async (trx) => {
    const sent = await readTicket(trx, ticket);

    if (sent === undefined || sent.outcome !== null) {
      return null; // decided before: the caller reads the outcome from the ticket
    }

    const token = claims.buildToken(`leaving/${ticket}`);
    const ask = { id: sent.impID, by: 'impd', token } as const;
    const imp = await core.imps.writeImp(trx, ask, {});

    if (isRefused(imp)) {
      return imp; // rolls back: nothing was decided, and the target asks again
    }

    const left = await core.imps.exportImp(trx, imp, 'same'); // the rights that are left

    if (isRefused(left)) {
      return left;
    }

    const gone = buildGoneClaim(claims.buildToken(`gone/${ticket}`));
    const moved = await core.imps.writeImp(trx, ask, { claim: gone });

    if (isRefused(moved)) {
      return moved;
    }

    await writeOutcome(trx, { ...sent, rights: left.toJson() }, 'moved');

    return null;
  });
```

The first accept changes the token, so a repeat would meet `CLAIM_CHANGED`. A caller that took that
for "aborted" would make both hosts drop their copy. So a caller that may repeat reads its own
record first, in the same transaction. The core can't do it for the caller, because it knows no
tickets. The commit also stores the [rights that are left](./the-imp.md#rights-that-go-on-the-way),
for the answer.

## What can arrive in the middle

| Event                          | A use                                            | A turn                                                   | A claim                          |
| ------------------------------ | ------------------------------------------------ | -------------------------------------------------------- | -------------------------------- |
| a kill, a reboot               | gone, with its connection                        | gone; stored work takes it again before anything listens | stays, and goes to `recover`     |
| the guest dies                 | its connections end; the count waits for `end()` | the next call on `held` finds no VM                      | stays                            |
| a stop that somebody asked for | goes on                                          | waits                                                    | refused without the token        |
| a removal                      | goes on                                          | waits                                                    | refused without the token        |
| shutdown                       | the feature closes its connections first         | the core waits for the turns under way                   | stays; a VM is put to sleep      |
| the same request twice         | two counts                                       | one after the other                                      | the owner reads its record first |
| an upgrade                     | gone, as with a kill                             | as with a kill                                           | stays; the next release reads it |

A removal that waits for a wake removes the imp when the wake ends. A use that opens while a forced
sleep ends sees that a turn has begun since its count, and wakes the imp again.

## What stays and what changes

| Behaviour                                                  |                                                                        | Held by the test                                                                                                                    |
| ---------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| A use counts before its wake, and ends when the wake fails | kept                                                                   | `imp-runtime.test.ts`: "it counts an exec before its wake and drops it when the wake fails"                                         |
| A removed token does nothing once its turn comes           | kept                                                                   | `create-imp-turns.test.ts`: "withImp refuses a caller whose token was removed before its turn, and runs no action"                  |
| The repair finishes for a refused caller                   | kept                                                                   | `create-imp-turns.test.ts`: "withImp completes impd's repair of a sleeping imp whose memory is lost, then refuses a removed caller" |
| Nobody else changes a moving imp                           | kept                                                                   | `create-imp-turns.test.ts`: "withImp refuses an imp whose move is in flight"                                                        |
| A helper never sleeps when idle                            | kept, now by its claim                                                 | `imp-runtime.test.ts`: "it never idle-sleeps an image builder"                                                                      |
| Policy, exposure and grants need no turn                   | kept; the refusal is now in the write                                  | new                                                                                                                                 |
| A turn also keeps storage clean-up out                     | dropped: clean-up passes over [held files](./files-and-checkpoints.md) | that page                                                                                                                           |
| A fork holds its new imp and its source at once            | dropped: it copies in one turn, then creates                           | new                                                                                                                                 |

## What holds each rule

| Rule                          | Held by                              | A bad case that the check refuses   | It can't see                                                 |
| ----------------------------- | ------------------------------------ | ----------------------------------- | ------------------------------------------------------------ |
| State changes only in a turn  | a type: `writeImp` takes no state    | `writeImp(…, { state: 'stopped' })` | code inside the core                                         |
| A write uses the proven ID    | `WritableImp` and the runtime checks | a copied proof or an ID in the row  | whether the feature chose the intended imp                   |
| Nobody waits for a second imp | a throw at the first nested wait     | a turn inside a turn on a free imp  | a queue that a feature builds for itself                     |
| Only its owner ends a claim   | a type: readers get no token         | `imp.claim?.token`                  | a second feature under the same name, which start-up refuses |
| Each claim has its recovery   | a type: `openClaims` needs `recover` | a claim with no `recover`           | whether `recover` is right                                   |
| A turn is short               | review                               | nothing                             | all of it                                                    |

## Builder decides

How turns are queued, how counts are kept, the log lines for a long turn, and the columns of a
claim.

## Designer's calls and assumptions

- The nested wait is refused when it runs, since no type can see it. A closed list of every change
  would let a type refuse it, and would bring each new kind of work back to the core.
- Each list says which imps it wants, and has no default. A default would let a list show an imp
  that has moved away, or let the firewall forget a helper.
- No caller nests two imps, and the guard has no exemption.

## Build it

1. Put today's lock, counts and "running and free" test behind `withImp`, `tryWithImp` and
   `openGuest`. Change nothing else.
2. Add the guard, logging only, and then throwing.
3. Add nullable claim columns, then enforce and recover claims. Keep the old checks for moves and
   builders until conversion.
4. Give policy, exposure and grants `writeImp` with the proof. Prepare images to recover builder
   claims before [conversion](../plan.md#12-claims).
5. Convert builder kinds to claims in one migration, which
   [stops on an open move](../route.md#12-claims) and names its row. Give a move its claim from its
   first step, with the ticket's ID in the token. Stop using the old columns and leave them in place
   until step 18.

## Done when

A ticked line names the test that proves it. The others stay open. Each path starts in
`services/daemon/src/`.

- [x] A running imp is opened while no turn is taken, and the call waits for nothing:
      `it opens a running imp while no turn is taken, and waits for nothing` in
      `core/uses/open-guest.test.ts`
- [x] An imp whose forced sleep ended while its row was read is woken:
      `it wakes an imp whose forced sleep ended while its row was read` in
      `core/uses/open-guest.test.ts`
- [x] A wait for a second imp inside a turn throws, though that imp is free:
      `#tryWithImp refuses a wait during a successful try` in `core/turns/create-turns.test.ts`
- [x] "it lets two boots make room by sleeping each other's imps" passes:
      `it lets a $kind and a wake make room by sleeping each other's imps`,
      `it answers two wakes that need each other’s memory at once, and lets neither wait for the other`
      and
      `it admits two competing boots without waiting on a held victim or returning a sleep operation`
      in `core/host-memory/create-memory-queue.test.ts`
- [x] A policy change is refused once the imp is claimed, and writes no row:
      `#setPolicy refuses when a move marks the imp after target lookup` in
      `services/network-policy/egress-service.test.ts` and
      `it refuses a policy change once the imp is claimed, and writes no row` in
      `core/write-imp/create-imp-writer.test.ts`
- [x] The type check rejects a stored row or filter with `impID`, `imp_id` or another unknown key, a
      table in both groups and `revokeFor` on a `'part'` or `'stays'` table:
      `it reserves the imp identifier even for stored variables and unions`,
      `it separates own tables, rights and retained rows` and
      `it rejects core tables and conflicting ownership and requires retained rows to be marked` in
      `core/tables/tables.test.ts`
- [x] A copied proof, another transaction and reuse after commit or rollback each throw before SQL:
      `it rejects a copied proof and a changed ID before SQL` and
      `it rejects the proof of a transaction that $end before SQL, in it and in another transaction`
      in `core/tables/open-table-core.test.ts`
- [x] After the handover writes the removal claim, `putFor` and `writeImp` throw with the old proof
      and with the returned imp, before the transaction ends:
      `it expires both proofs after handing an imp over, before any further SQL` in
      `core/write-imp/create-imp-writer.test.ts`
- [x] A hidden `impID`, `imp_id` or unknown key and an invalid revocation throw before SQL, and an
      empty revocation filter leaves every other imp's rights intact:
      `it rejects a hidden %s on every scoped path before SQL`,
      `it refuses a revocation on a stays table even when the runtime caller has no type` and
      `it scopes empty revocation to exactly one imp even after a claim` in
      `core/tables/open-table-core.test.ts`
- [x] A second write with the old token is answered with `CLAIM_CHANGED`:
      `it expires both proofs after handing an imp over, before any further SQL` in
      `core/write-imp/create-imp-writer.test.ts`. The accept itself is tested with
      [moves](../features/moves.md)
- [x] A handed-over imp stays claimed, whoever asks:
      `it hides an imp that this host handed over, and lets no call start or remove it` in
      `impd/create-impd.test.ts`
- [x] A claimed imp goes to its owner's recovery before anything listens:
      `it recovers a claim after matching the running VM and before afterImps` in
      `impd/create-impd.test.ts`
- [x] A caller that asks for the shown imps gets no hidden one:
      `it expires write proofs as a claim starts, changes token, and becomes removal-only` in
      `core/write-imp/create-imp-writer.test.ts`
- [x] Every mode answers `PARKED` while work is parked, and a setting of that imp can still be
      written: `#openGuest with %s refuses the running guest of an imp whose create steps changed`
      and `#imps.update lets the owner change settings while work is parked` in
      `features/events-and-operations/create-operation-routes.test.ts`
