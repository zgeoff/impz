# What does impd do when a guest hangs?

Read this before you change how impd finds or restarts a guest that hangs, or to find out why it
restarted one.

A guest can hang while its VM runs on. The imp's row says `running`, which is true, so nothing else
notices. The watchdog reports such an imp, and restarts it when the operator chose that.

## What the operator chooses

| `IMP_WATCHDOG_ACTION` | What happens once a guest has been silent for too long                              |
| --------------------- | ----------------------------------------------------------------------------------- |
| `report`              | The log gets one warning, and the imp shows `agentSilentSince`. This is the default |
| `restart`             | The same, and the imp boots cold                                                    |
| `snapshot`            | The same, and impd first keeps the guest's memory for the operator to look into     |

`IMP_WATCHDOG_TIMEOUT_S` sets how long a guest may stay silent. The default is 60 seconds.

The watchdog restarts one imp at most three times in an hour. The second restart waits until 60
seconds after the first, and the third until 120 seconds after the second. After the third, the
watchdog only reports, and logs that once. A restart that fails counts too. A restart of impd resets
the count.

## When a silence counts

The watchdog follows [guest activity](../../services/guest-activity/DESIGN.md), before idle sleep. A
silence belongs to one VM. It ends, and the next one counts from zero, when:

- the guest answers a look, or the ping of 5 seconds below;
- a look finds that an operation or a claim has the imp, which guest activity calls `skipped`;
- somebody has the imp when the watchdog starts or ends the ping of 5 seconds, or when it wants to
  restart it;
- the guest answers the ping of 1 second below;
- another VM replaces the silent one, or the VM has gone;
- the watchdog has restarted the imp, or its restart failed.

A dead VM isn't silence. Guest activity repairs its row, and the watchdog says nothing. When the VM
dies during the ping of 5 seconds, the watchdog can still log that the VM runs. That line stays in
the log after the repair.

When the silence has lasted long enough, the watchdog checks twice before it restarts an imp:

1. It sends a ping with 5 seconds to answer. When that fails, it reports the silence.
2. It takes the imp's turn, if the imp is free, and sends a ping with 1 second to answer. It leaves
   the imp alone when the guest answers or the imp has another VM.

A restart that must wait for its 60 or 120 seconds leaves the silence open, so the first look after
the wait restarts the imp.

A guest that hangs serves neither its connections nor its leases, so neither stops a restart. The
imp keeps its leases. Its cold boot has the cause `watchdog`, and `coldBootReason` on the imp says
why. The core stores the restart as an `imp.restart` operation, and goes on with it after a restart
of impd.

## When the host's kernel fails

A fault in the host's kernel can kill an imp's VM and keep its disk. The core then refuses to start
that imp until the host reboots, as [life](../../../../../docs/design/core/life.md) says.

While the core holds an imp back for this, `/health` lists the warning `HOST_NEEDS_REBOOT`: how many
imps wait, and what to do. It takes the place of the general notice, which `/health` gives after any
fault in the host's kernel. The gauge `imp.host.reboot_needed` is 1 after any such fault too, so an
operator also hears of one that caught no imp.

## Keeping the memory

With `snapshot`, impd pauses the guest and saves its memory, with a clone of its disk from the same
moment, before it stops the VM. The log gives the ID of each, and the imp shows the disk's as
`keptMemory`. The clone copies nothing.

- Each imp keeps only its newest memory. The older one goes once the newer one is saved, so a full
  disk leaves the older one in place.
- The files go in the commit that removes the imp, so a kill of impd leaves none behind.
- A kill of impd just after a memory is saved can leave the older one beside it, until the next
  memory is saved or the imp is removed.
- The restart goes on when the memory can't be kept. The log says why.
- When impd is killed while it saves the memory, the guest goes on at the next start of impd. It
  still hangs, so the watchdog counts its silence from zero and tries again.
- No imp wakes from these files.
- No procedure sends these files, and only impd's own user can read the memory, because it holds the
  guest's secrets.

## What an agent can read and do

| It reads                                             | It means                                        | It does                                                                                |
| ---------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------- |
| `agentSilentSince` on an imp                         | the guest hangs, or is very busy                | reads the CPU figures of the imp first, then `imps.stop` with `force` and `imps.start` |
| `keptMemory` on an imp                               | its memory from before a restart is on the host | asks the operator to look into it                                                      |
| `coldBoots` with the cause `watchdog`                | it was restarted                                | starts its work again                                                                  |
| three such boots in an hour                          | a restart doesn't help                          | rolls the imp back to a checkpoint, or looks into its memory                           |
| the warning in `/health` that imps wait for a reboot | the host's kernel failed                        | asks the operator for a reboot, or moves the other imps away first                     |

## Done when

A ticked line names the test that proves it, with a path that starts in `services/daemon/`. An open
line in quotes is the title of a test to write, from the
[planned design](../../../../../docs/design/features/watchdog.md).

- [x] A silent guest is reported once, after a longer ping:
      `it reports a silent guest once, after a longer ping` in
      `src/features/watchdog/create-watchdog.test.ts`
- [x] An imp that somebody held counts from zero:
      `it starts to count again for an imp that somebody held` and
      `it starts to count again for an imp that somebody took $title` in
      `src/features/watchdog/create-watchdog.test.ts`
- [x] A guest restarts as soon as its wait is over:
      `it restarts a guest as soon as its wait is over` in
      `src/features/watchdog/create-watchdog.test.ts`
- [x] A guest restarts cold, with an open use and a lease on the imp, and the imp says why:
      `it keeps the lease and hold through a watchdog %s` in
      `src/features/leases/create-leases.test.ts`
- [x] The imp restarts though its memory could not be kept:
      `it boots the imp cold and keeps nothing under snapshot when the disk has no room` in
      `src/impd/build-watchdog-drivers.test.ts`
- [x] It keeps one memory for each imp, and none for a removed one, also when impd was killed right
      after the removal: `it keeps one memory for each imp` and
      `it keeps no memory for a removed imp when impd was killed %s of the removal` in
      `src/impd/build-watchdog-drivers.test.ts`
- [x] The host's fault shows in the warning and the gauge until the reboot:
      `it warns while a kernel fault holds an imp back, and not after a reboot` in
      `src/impd/build-watchdog-drivers.test.ts`
- [x] End to end on real Firecracker: a paused VM whose agent stops answering comes back under
      `restart`: `it restarts a paused VM whose agent stops answering under $action` in
      `e2e/recover-chaos-watchdog.test.ts`
- [x] End to end on real Firecracker: a guest whose agent was stopped comes back under `restart`:
      `it restarts a guest whose agent was stopped` in `e2e/recover-chaos-watchdog.test.ts`
