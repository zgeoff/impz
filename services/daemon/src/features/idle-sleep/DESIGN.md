# When does an unused imp go to sleep?

Read this before you change when an imp sleeps, or to find out why one stays awake.

An imp sleeps after 60 seconds without a sign of use, and the next request wakes it. Every two
seconds [guest activity](../../services/guest-activity/DESIGN.md) looks at each running guest and
gives this feature the result. While an imp is in use, the feature moves its last active time. Once
the time is up, it tries to put the imp to sleep.

## What counts as use

`explainAwake` answers with the reason beside the first sign that fits.

| Reason                                   | The sign                                                          |
| ---------------------------------------- | ----------------------------------------------------------------- |
| `hold`                                   | A lease or a hold is live.                                        |
| the kind of connection, such as `tunnel` | A connection through impd is open.                                |
| `tcp`                                    | The guest reports an open TCP connection.                         |
| `cpu`                                    | The guest used more CPU than the limit since the previous look.   |
| a code such as `BUSY`, or `DISK_FULL`    | The imp was due to sleep, and something refused the last attempt. |
| `recent`                                 | None of these, but the imp was in use less than 60 seconds ago.   |

Set the time with `IMP_IDLE_TIMEOUT_S`. Set the CPU limit, in percent of one core, with
`IMP_IDLE_CPU_PERCENT`. The first look at a VM has no earlier CPU figure, so CPU can't count then.

A silent guest gives no count of TCP connections, and silence is no sign of use. If a guest reports
a TCP connection and then falls silent, the imp sleeps 60 seconds after the look that saw the
connection.

While a proxied WebSocket is open, a caller who reads the imp sees its last request as now. The row
keeps the time of the request that opened the connection.

## Who can refuse a sleep

The feature only tries, and never waits for the imp. impd refuses the attempt when somebody has the
imp, when a lease or a connection is open, or when the imp was used after the look. A part that
still needs the guest can refuse through its stop hook, and `explainAwake` answers with that part's
own code and message. After a refusal the guest runs on, and the next look tries again. If
Firecracker dies while it saves the memory, the imp stops.

An operation that is parked on the imp also keeps it awake, and `explainAwake` answers `PARKED`.

The last CPU figure and the last reason stay in memory, and count for one VM. impd keeps the times
of the last use in the database, so a restart of impd doesn't start the 60 seconds again. An imp
whose only use was its CPU can sleep at the first look after a restart that took longer than that.
Its work goes on when it wakes.

## Done when

A ticked line names the test that proves it, with a path that starts in `services/daemon/`.

- [x] An imp sleeps 60 seconds after its last use, and not before, for a use of each kind:
      `it sleeps an imp 60 s after its last use, and not before: $use` in
      `src/features/idle-sleep/create-idle-sleep.test.ts`. For the calls that take a lease and a
      hold, `it keeps an idle imp awake for a live lease, and lets it sleep after the release` and
      `it keeps an idle imp awake for a live hold, and lets it sleep after hold 0` in
      `src/features/leases/create-leases.test.ts`
- [x] A restart of impd doesn't start the 60 seconds again:
      `it keeps the activity clock through an impd restart and waits the whole idle time` in
      `src/impd/create-activity-loop.test.ts`
- [x] Idle sleep gives way to a request that opened after the look, to one that also ended, and to a
      lease: `it gives way to $arrival that opened after the look` and
      `it gives way to a request that opened after the look and also ended` in
      `src/features/idle-sleep/create-idle-sleep.test.ts`
- [x] CPU figures are compared for one VM alone: `it compares CPU figures of one VM alone` in
      `src/features/idle-sleep/create-idle-sleep.test.ts`
- [x] A silent guest sleeps only after the whole time without a sign:
      `it sleeps a silent guest only after the whole time without a sign` in
      `src/features/idle-sleep/create-idle-sleep.test.ts`
- [x] After a full disk, the next look tries again, and explain gives the reason:
      `it tries again at the next look after a full disk, and says so in explain` in
      `src/features/idle-sleep/create-idle-sleep.test.ts`
- [x] Explain says what keeps an imp awake, for `hold`, a connection, `tcp`, `cpu` and `recent`:
      `it says what keeps an imp awake: $because` in
      `src/features/idle-sleep/create-idle-sleep.test.ts`
- [x] A relayed connection keeps an imp awake, and its listener does not:
      `it keeps an imp awake while a relay of a reverse forward is open, and not for its listener`
      in `src/impd/create-activity-loop.test.ts`
- [x] End to end on real Firecracker, an imp with a quiet WebSocket stays awake, and sleeps after it
      closes: `it keeps an imp awake for a quiet WebSocket, and sleeps it after the socket closes`
      in `e2e/journey-sleep-websocket.test.ts`
