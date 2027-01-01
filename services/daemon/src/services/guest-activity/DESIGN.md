# What each running guest is doing

The guest activity service asks each eligible guest once per pass. The session recorder, watchdog
and idle check all see the same answer. Asking the guest wakes nothing, opens no use and changes
neither activity nor request time.

```mermaid
flowchart LR
  guest[Guest agent] --> activity[Guest activity]
  cpu[CPU time of the VM, from the core] --> activity
  activity -->|1| sessions[Session recorder]
  activity -->|2| watchdog[Watchdog]
  activity -->|3| idle[Idle check]
```

Keep the idle check last. The guest can go to sleep during that check, so record sessions and start
following their logs first. Limit each follower’s waits because a stuck follower delays the next
pass for every guest.

## What a follower can rely on

| Result     | What happened                                                   | What the follower knows                                                                                                  |
| ---------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `answered` | The agent reported activity.                                    | The guest supplied a TCP connection count and a session list. A failed ping leaves the inner container’s status unknown. |
| `silent`   | The agent failed to report activity and the same VM still runs. | The watchdog can count the silence. Only the idle check treats missing connections as zero.                              |
| `skipped`  | A claim or a turn prevented a reliable reading.                 | The watchdog starts its count over. The idle check leaves the imp alone.                                                 |

If the VM has stopped or another VM has replaced it, impd sends followers neither `answered` nor
`silent` for the old VM. A replacement VM starts with its own CPU baseline. The idle check compares
cumulative host CPU time across readings, so it leaves the interval that telemetry measures intact.

## Reading the inner container’s status

A successful ping alone cannot supply `inner`. The service keeps the last answer in memory for one
run of the VM. If impd skips the request, you can still see the previous answer. If the agent fails
to answer, impd clears the reading before checking whether the VM still runs. Restarting impd clears
all readings. When you replay events, an older VM never inherits the current VM’s answer.

## When the next check runs

The `idle` timer waits two seconds after each pass. impd leaves out sleeping and stopped imps and
any imp hidden during a move. A running builder, an imp with a visible move in progress or an imp
held by another operation gets `skipped`. A lifecycle change during a request also interrupts the
check.

impd asks the other running guests concurrently. Each guest gets one second to answer the activity
request and the parallel ping.

## Done when

Each line names the test that proves it, with a path that starts in `services/daemon/src/`. When a
check produces a result, the service gives the same result to each follower in order. The pass
covers visible, running imps. If a turn or claim blocks access to an imp in the pass, the service
reports `skipped`. After a failed reading, the service asks the core to check and repair the row
through `repairImp`. The service sends no result for a dead VM.

- [x] Every follower gets one answer, in the order of the list:
      `it shares one answer in order and names the follower that threw` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] A follower is told that a guest is silent, and gets no reading:
      `it clears the last answer on silence and gives followers no reading` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] The answer is `skipped` for an imp that somebody holds, and for a claimed one:
      `it skips a busy imp and a claimed builder without asking either` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] The answer is `skipped` when a turn began while the guest was asked:
      `it skips a reading when a turn starts during the request (answered: $answered)` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] The answer counts when a repair overlaps the request and leaves the same VM running, because
      the reading is still of that VM:
      `it checks the VM after a repair still running when the guest replies` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] The answer is `skipped` when the repair outlasts the request's deadline:
      `it skips the result if the repair outlives the guest deadline` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] The row of a dead VM is repaired, and no follower hears of a silence:
      `it repairs a dead VM without telling followers of a silence` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] The next follower runs when one throws, and the one that threw is named:
      `it shares one answer in order and names the follower that threw` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] The other imps are checked when the check of one throws:
      `it finishes other guests independently and waits for a slow one before the next pass` in
      `services/guest-activity/create-guest-activity.test.ts`
- [x] A check changes no activity time and opens no use:
      `it asks for activity and inner status together without opening a use or changing timestamps`
      in `impd/create-activity-loop.test.ts`
- [x] No last answer stays from before a sleep:
      `it shows no inner container from before a sleep once the imp wakes` in
      `impd/create-activity-loop.test.ts`
- [x] Idle sleep comes last among the followers:
      `it clears watchdog silence and saves newly seen sessions before idle sleep` in
      `features/sessions/create-sessions.test.ts`

[`create-activity-loop.ts`](../../impd/create-activity-loop.ts) lists the followers in order.
