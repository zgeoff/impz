# What each running guest is doing

What is each running guest doing, asked once for everyone who needs it?

Idle sleep, the watchdog, the session list and the session logs all depend on one question to the
guest agent: what are you doing? Asked from inside idle sleep, the answer feeds the others as a side
effect, and a change to idle sleep changes them all. This service asks the question and gives the
answer to each of them. It decides nothing.

## The call

A feature gives a function, and the feature list hands it to the service.

```ts
const activity = createGuestActivity({
  ...needs,
  followers: [
    { name: 'sessions', follow: sessions.follow }, // the session list and the session logs
    { name: 'watchdog', follow: watchdog.follow },
    { name: 'idle-sleep', follow: idleSleep.follow }, // last, because it may put the imp to sleep
  ],
});

// the imps API shows what a guest last said
activity.readLast(imp)?.inner; // { up: true, restarts: 0 }
```

```ts
// services/guest-activity
export interface GuestReading {
  readonly tcpConnections: number;
  readonly sessions: readonly Json[]; // as the agent lists them; the agent protocol owns the type
  readonly inner: Json | null; // the inner container, null from an agent that can't tell
}

export type Seen =
  | { readonly kind: 'answered'; readonly reading: GuestReading; readonly cpuMs: number | null }
  | { readonly kind: 'silent'; readonly cpuMs: number | null } // awake and free, and gave no answer
  | { readonly kind: 'skipped' }; // busy or claimed: nobody asked it

export type FollowGuest = (imp: Imp, seen: Seen) => Promise<void>;

export interface GuestActivity extends Feature {
  // the last answer from this run of the VM; null after a silence, a sleep or a cold boot
  readonly readLast: (imp: Imp) => GuestReading | null;
}

export interface ActivityNeeds {
  readonly imps: Pick<Imps, 'listImps' | 'openGuest' | 'repairImp' | 'readUsage'>;
  readonly ask: (dial: OpenGuest['dial']) => Promise<GuestReading>; // 1 s, then it throws
  readonly followers: readonly { readonly name: string; readonly follow: FollowGuest }[];
}
```

Three features follow it: [`features/sessions`](../features/sessions.md),
[`features/watchdog`](../features/watchdog.md) and
[`features/idle-sleep`](../features/idle-sleep.md). The imps API
([`features/imps-api`](../features/imps-api.md)) reads the last answer. `VmUsage` is the host's
figure for one VM, from the core, with the memory that the VM has now.

## One look at one guest

```ts
const look = async (imp: Imp): Promise<Seen | null> => {
  const ask = { id: imp.id, by: 'impd' } as const;
  const guest = await needs.imps.openGuest(ask, { countAs: null, mode: 'now' });

  if (isRefused(guest)) {
    return { kind: 'skipped' }; // a turn or a claim is in the way
  }

  const usage = await needs.imps.readUsage(guest.vmID).catch(() => null);
  const reading = await needs.ask(guest.dial).catch(() => null);

  guest.end();

  if (reading !== null) {
    last.set(imp.id, { vmID: guest.vmID, reading });

    return { kind: 'answered', reading, cpuMs: usage?.cpuMs ?? null };
  }

  last.delete(imp.id);

  const now = await needs.imps.repairImp(imp.id);

  if (now?.vmID !== guest.vmID) {
    return null; // the VM was gone: the row says so now, and followImps has told everyone
  }

  return now.isBusy ? { kind: 'skipped' } : { kind: 'silent', cpuMs: usage?.cpuMs ?? null };
};
```

An error becomes an answer at each step, so one bad guest can't stop the look at the others.

- **Silence isn't "no connections".** A guest that gives no answer may be busy, stuck or gone. A
  follower gets `silent`, and never a reading with zeros in it.
- **Skipped isn't silent.** While somebody holds an imp, its guest may be frozen for a copy or on
  its way to sleep. Nobody asked it, so the watchdog starts its count again.
- **A dead VM is no follower's business.** `repairImp` puts the row right, and each feature hears of
  the stop from `followImps`, as it would for any other stop.

## Constraints

- The service looks at every shown, running imp every 2 s. The timer is named `idle`, because the
  tests of the followers fire it by that name.
- It asks all guests at the same time. The next pass starts after the last one has ended.
- A question has 1 s. The inner container is asked beside it, also with 1 s, and its silence alone
  gives `inner: null` in an answer.
- A look counts as no use. It writes neither `lastActiveAtMs` nor `lastRequestAtMs`, and wakes
  nothing.
- The followers of one imp run one after another, in the order of the list. When one throws, the log
  names it, and the next one runs.
- `idle-sleep` stands last, so a session that a guest reports is on record before that guest sleeps.
- `readLast` answers for one run of a VM: it compares `imp.vmID` with the VM that gave the answer.
- Everything here is in memory. The service has no table and makes no stored work.

## Today's behaviour

| Behaviour                                                                           | Here                                                                                                          | The test that holds it                                                                                                             |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| One pass every 2 s feeds sleep, sessions, logs and the watchdog                     | kept                                                                                                          | `idle-loop.test.ts`, `journey-sessions.test.ts`                                                                                    |
| A busy imp resets the watchdog's count                                              | kept, as `skipped`                                                                                            | `agent-watchdog.test.ts`                                                                                                           |
| The inner container shows only while the agent answers, and not from before a sleep | kept, in `readLast`                                                                                           | "it shows no inner container once the agent stops answering", "it shows no inner container from before a sleep once the imp wakes" |
| A silent guest reads as one with no connections                                     | changed: followers see `silent`, and [`features/idle-sleep`](../features/idle-sleep.md) decides what it means | the builder writes one in `idle-sleep`                                                                                             |
| Reading an imp or a list finds a dead VM                                            | changed: this pass finds it within 2 s, and the API's reads call `repairImp` themselves                       | `check-liveness.test.ts`                                                                                                           |
| The pass asks image builders too                                                    | changed: nobody asks a claimed imp, so neither the watchdog nor idle sleep acts on one                        | the builder writes one here                                                                                                        |

## When something happens in the middle

| Event                              | Between two passes                                                 | While a guest is asked                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| impd is killed                     | nothing is stored: each follower starts its counts again           | the same                                                                                                       |
| the host reboots                   | the start finds each VM gone before this timer runs                | the same                                                                                                       |
| the guest dies                     | the next pass is silent, and repairs the row                       | silent within 1 s, then the same                                                                               |
| a sleep, stop or destroy begins    | `skipped`, or not listed any more                                  | the answer stands, or the repair shows another `vmID` and nobody is told                                       |
| a checkpoint freezes the guest     | `skipped`                                                          | `skipped`, when the turn is still held after the silence; else one `silent` pass, far from the watchdog's 60 s |
| the VM is replaced by a cold start | the new `vmID` is asked                                            | the old one's silence tells nobody                                                                             |
| an upgrade of impd with live imps  | the new impd asks an older agent, and what it can't tell is `null` | the same                                                                                                       |

There is nothing to refuse, to cancel or to undo. At shutdown the core stops the timers first, and a
pass that is under way ends within its 1 s for each guest, apart from a sleep that it began.

## What holds each boundary

| Boundary                                | Held by                                         | What that can't see                                                                         |
| --------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| The service knows no feature            | a type: it gets functions and names for the log | an order in the feature list that puts `idle-sleep` too early; a test of the list checks it |
| Silence can't pass for an empty reading | a type: `silent` has no `reading`               | a follower that treats the two alike                                                        |
| A look isn't a use                      | `countAs: null` and a test                      | nothing known                                                                               |

## Builder decides

- where the reading is parsed, and which fields of the agent's answer it keeps
- how a pass limits the number of guests it asks at once, if a measurement calls for it

## Designer's calls and assumptions

- `skipped` is a third answer. The alternative, no call at all, would let a watchdog count a silence
  across a copy that held the guest still.
- The service keeps the last answer. Turned down: each reader keeps its own, with its own rule for
  when it goes stale.
- The host's CPU figure comes with each look, so idle sleep compares two figures from the same
  moments. Without that figure, idle sleep can't tell a busy guest that has no connections.

## Accepted risks

- A follower that hangs holds up the passes for every imp. All imps stop going to sleep, which the
  operator sees in the host's memory. A restart of impd puts it right, and the log's last line names
  the follower. A follower limits its own waits.

## Build steps

1. Move the read out of idle sleep into this service, with the three followers in the same order,
   changing nothing.
2. Give followers `Seen` in place of an empty reading.
3. Move the inner container's state into `readLast`, and delete the old cache.

## Done when

- [ ] "it gives one answer to every follower, in the order of the list"
- [ ] "it tells a follower that a guest is silent, and gives it no reading"
- [ ] "it says skipped for an imp that somebody holds, and for a claimed one"
- [ ] "it says skipped when a turn began while the guest was asked"
- [ ] "it repairs the row of a dead VM, and tells no follower of a silence"
- [ ] "it runs the next follower when one throws, and names the one that threw"
- [ ] "it changes no activity time and opens no use"
- [ ] "it gives no last answer from before a sleep"
- [ ] "the feature list puts idle sleep last among the followers"
