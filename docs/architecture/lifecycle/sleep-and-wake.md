# Sleep and wake

A sleep writes an imp's whole memory to a snapshot on disk and ends its Firecracker process, so the
imp holds no RAM. A wake starts a new Firecracker that loads the snapshot, and the guest goes on
with every process where it was. An imp sleeps when the idle loop finds it idle, when the
[RAM governor](./ram-governor.md) needs its room, when a caller asks, or when impd stops on a signal
that sleeps its VMs ([lifecycle](./lifecycle.md)). The [lifecycle](./lifecycle.md) runs each sleep
and wake under the imp's lock.

## Sleep

A snapshot is a pair of files, the VM state and the memory file, and one small record, `meta.json`,
that commits them. A wake loads the files only when their `meta.json` is in place, even after a
power loss, so the record is the only thing a crash has to get right. Once a wake begins, it holds
the record as `meta.json.loading` ([Wake](#wake)).

1. Under the imp's lock, impd first holds room on the disk for the whole memory, since the memory
   file is written at full size before its zero pages become holes. When the disk cannot take it,
   the imp stays awake and the sleep fails with `DISK_FULL`
   ([disk space](../storage/disk-space.md)).
2. An elastic guest gives back the memory it can spare, so the snapshot is smaller
   ([elastic memory](./elastic-memory.md#sleep)). impd reads the guest's sessions and services one
   last time, for the listings of a sleeping imp ([sessions](../guest/sessions.md)).
3. impd deletes the old `meta.json`, so no crash from here on can pair the old record with new
   files.
4. It waits for one of the host's sleep slots. A snapshot pushes the whole memory file through the
   host's page cache, and a few at a time keep a burst of sleeps from flooding it.
5. It pauses the VM and has Firecracker write a snapshot into new files: a full snapshot for a VM
   that booted, and a diff snapshot for a woken one, except in the cases under
   [woken VMs](#the-sleep-of-a-woken-vm). If the snapshot fails, impd deletes the new files and
   resumes the VM, and the imp stays awake, except in the cases that
   [the operation](#the-sleep-as-an-operation) lists.
6. It kills Firecracker. The VM is paused and its state is on disk, so nothing needs a clean
   shutdown.
7. It renames the new files over the old ones, digs holes in the memory file where the guest's pages
   are zero, flushes the files and their directory, and writes `meta.json`, flushed and renamed into
   place. In the transaction that ends this step, it sets the imp's row to `sleeping`. Last, the
   `removeGroup` step removes the VM's group record and its jail
   ([the operation](#the-sleep-as-an-operation)).

impd never writes into a memory file a VM has mapped. A woken VM maps its memory file privately and
faults pages in from it, so the next sleep always writes new files and renames them over.

The tap stays across a sleep, because the snapshot records its name, and a container restart, which
removes every tap, makes it again before the next wake.

### The sleep as an operation

`sleepVm` queues the `vm.sleep` operation with the imp's ID as its target and joins its run. The
params are JSON: the VM ID, the placement, the snapshot paths, the size the guest holds plugged, and
what the imps layer read before the sleep for `meta.json` and the `slept` event, such as the
sessions, the services, the RAM size and the boot identity. A sleep that only writes a snapshot,
such as the watchdog's, has none of that and commits no row. Each step makes the cgroup again from
the params and reaches admission and the cgroup's kill count through the same dependencies as a
wake, so a sleep that a restart cut finishes without the process that queued it.

[Durable work](../durable-work.md#operations) defines the restart rules. A restart treats the steps
of a sleep as follows:

| Step             | Rule    | After a restart                                                                                               |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `checkMemory`    | `rerun` | the step runs again, and changes nothing                                                                      |
| `copyMemoryBase` | `rerun` | the step writes the new files again, and gives the cgroup limit back when it fails                            |
| `pause`          | `rerun` | the step pauses again, and skips a VM that is paused already                                                  |
| `writeMemory`    | `fail`  | the sleep fails and rolls back                                                                                |
| `stop`           | `rerun` | the step runs again, and a stop of a gone VM does nothing                                                     |
| `commitMemory`   | `rerun` | the step moves the files that are still new, finds the others moved, and writes `meta.json` and the row again |
| `removeGroup`    | `rerun` | the step removes the group's record and its jail, and leaves a group that is gone alone                       |

A sleep that a restart cut in any step but `writeMemory` finishes as `sleeping` once impd starts,
before the reconcile runs. A sleep cut in `writeMemory`, or between `pause` and `writeMemory`, rolls
back. The undo of `writeMemory` removes the partial memory files and the file the VM woke from. The
undo of `pause` resumes the VM once admission has its RAM, and admission may not sleep other imps
for it. The imp stays `running`. Three cases leave the VM paused or stopped:

- When the imp's row is not `running` with that VM, the undo leaves the VM paused, so no guest
  writes the disk.
- When admission has no room, the undo leaves the VM paused and succeeds. The startup reconcile
  resumes it once admission has room.
- When the resume fails, the undo stops the VM. A VM that neither resumes nor stops is a
  `VmSurvivedError`, and the imp goes to `error` with its VM ID. When that happens in a recovery,
  the sleep stays open, and the startup reconcile sets the imp to `error` with the VM ID.

A `stop` that fails has begun the teardown, so its undo stops the VM again and never resumes the
guest. A VM that will not stop leaves the pause on it, and the imp goes to `error` with its VM ID.

A sleep that fails after `stop` removes the partial memory, sets the imp to `stopped` and shows an
OOM kill in the row's error. The kill count that `copyMemoryBase` saved in its undo record, read
before the lift of the limit, is what a later count of the imp's cgroup is compared with. A sleep
that a restart cut and whose VM the limit killed has no caller to report it, so the undo of
`copyMemoryBase` sets the imp to `stopped` with that error.

The imps layer keeps what sits around the operation: the wait for a young guest, the sleep slot, the
release of admission, the list of the blocks the page handler served, the memory warm-up and the log
line. A sleep that recovery finished skips the list, the warm-up and the log line, so its next wake
on huge pages reads cold.

### The sleep of a woken VM

A woken VM takes a diff snapshot, which writes only the pages the guest wrote since the wake. A full
snapshot of a woken VM reads every page it never touched back from the old memory file, one disk
read per page, so its sleep takes as long as the whole memory takes to read. The wake loads the
snapshot with KVM's dirty page log on, and KVM spends guest CPU time recording each page the guest
writes.

Before the pause, impd copies the old memory file into the new one, with holes kept as holes and
blocks shared where the filesystem clones them. The VM never writes into the file it maps, so the
copy is whole while the guest runs. Firecracker then writes the dirty pages over the copy, and the
new file holds the full memory, as a full snapshot would. A VM that tracks no dirty pages, such as
one that booted cold or restored a template, takes a full snapshot, with one exception: a guest on
huge pages tracks none either, but finds its written pages another way and takes a diff
([huge pages](./huge-pages.md#sleep)). If the copy fails, impd also takes a full snapshot, which
writes every page over what the copy left.

A diff snapshot can fail after Firecracker has cleared its dirty page log, and a later diff would
then miss the pages that log held. So when any snapshot fails, impd removes the memory file the VM
woke from, if there is one, before it resumes the VM. The VM keeps its private mapping of that file.
The next sleep has no file to copy and takes a full snapshot.

## Wake

1. impd reads `meta.json` and checks the snapshot against this host
   ([snapshot identity](#snapshot-identity)). With no snapshot, or one this host cannot load, the
   wake boots the disk cold instead. It does the same for a snapshot that a guest already resumed
   from ([spent memory](#spent-memory)).
2. It sets up the imp's cgroup and asks the governor for room: the larger of what the VM owned at
   its sleep and a floor for a fresh wake. When the budget has no room, the imp stays asleep with
   its snapshot. When the imp can boot on the huge page pool instead, it boots cold there, as the
   `no-room` fallback.
3. It queues the wake as a durable operation of kind `vm.wake` ([below](#the-wake-as-an-operation)).
   The operation makes the tap if it is gone, starts Firecracker in the jail, and loads the snapshot
   as the first API call, paused.
4. The operation's `resume` step starts. In the transaction that marks the step started, impd
   records the snapshot as spent. From here the guest may run and write its disk. The step asks the
   governor for room again, seals the jail, so no guest code runs while the VM can still change its
   files ([isolation](../isolation.md#the-jailer)), and resumes the VM.
5. The `waitForGuest` step pings the agent until the agent answers, and sends it the host's clock.
   Without that, the guest clock stays behind by the time asleep: the guest's clocksource keeps
   counting from where the snapshot stopped. The wait's deadline is long enough for a guest on huge
   pages whose memory file is cold
   ([the warm after a sleep](./huge-pages.md#the-warm-after-a-sleep)): its handler reads each block
   from disk before the guest can answer.
6. In the transaction that ends that step, impd sets the imp's row to `running` with the new VM ID.
   The lifecycle then deletes `meta.json`.

If the load, the jail's seal or the agent fails, impd kills the new VM and boots the disk cold. When
the failure came after the resume started, impd drops the snapshot: the guest may have run and
written its disk, so the snapshot no longer matches it. The disk is always the truth, and a lost
memory is the cost. When the failure came before the resume, no guest ran from the snapshot, so it
stays, and when the budget turns the cold boot away, the imp stays asleep with it.

### The wake as an operation

`wakeVm` queues the `vm.wake` operation with the imp's ID as its target and joins its run. The
params are JSON: the VM ID, the placement, the read-only files, the huge page choice, the
`createdAt` of the snapshot and the agent version the snapshot recorded. Each step makes the cgroup
and the jail again from them. A step reaches the network, admission and the cgroup's kill count
through dependencies that the composition root gives the runtime, keyed by the imp's ID, so a wake
that a restart cut runs without the closures of the process that queued it. A wake that a restart
cut never boots cold: it finishes, or it fails and the imp's next wake boots cold.

[Durable work](../durable-work.md#operations) defines the restart rules. A restart treats the steps
of a wake as follows:

| Step           | Rule      | After a restart                                                                                                                                                        |
| -------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `launch`       | `unknown` | `inspect` decides: a VM that is `gone` launches again, a launched, loaded or paused VM counts as launched, and an unresponsive VM is stopped, then launches again      |
| `loadMemory`   | `unknown` | `gone` launches again under the same VM ID and loads, `launched` loads, `loaded` or `paused` counts as loaded, and an unresponsive VM is stopped and handled as `gone` |
| `resume`       | `unknown` | `loaded` or `paused` resumes again, `running` counts as resumed, and `gone` or `unresponsive` fails the wake                                                           |
| `waitForGuest` | `rerun`   | the step runs again, and its write sets the row to `running`                                                                                                           |

A failed wake undoes `launch`, which stops the VM's group and removes its record. What the imp keeps
depends on whether `resume` started:

- When `resume` never started, the memory stays and the imp stays `sleeping`.
- When `resume` started, impd removes the memory and the imp goes to `stopped`, with a next boot
  that records the cause `wake_fallback`. A live wake does this through its fallback boot. After a
  restart, the reconcile does it ([spent memory](#spent-memory)).

A VM that will not stop is never a fallback. The operation stays open, the live wake throws
`VmSurvivedError`, and the imp goes to `error` with the VM ID of the group.

### Spent memory

The `resume` step's start write sets `spent_memory_at` on the imp's row to the `createdAt` of the
snapshot it restores. A wake treats its memory as spent when the two are equal, so a later sleep,
which writes a snapshot with another `createdAt`, never has to clear the column. Spent memory never
restores: the wake removes it and falls back as `load-failed`, with a detail that says a guest
already resumed from it. The fallback's `isMemoryKept` is true only when `resume` never started.

The wake never writes `meta.json.loading`. The row, the spent stamp and the operation's open state
replace it. The liveness check and the sweep of unused system drives count an open wake where they
counted the marker.

A restart settles a sleeping imp in this order. Each open operation runs to its end first. The
reconcile then removes the snapshot and sets the imp `stopped` when the imp's `spent_memory_at`
equals the snapshot's `createdAt`. It does the same for a `meta.json.loading` that an older impd
left, with one exception: when the older impd's wake only launched the marker's VM, the marker goes
back to `meta.json`, the snapshot stays and the imp stays `sleeping`. That VM is no guest's, so impd
stops it.

## Snapshot identity

A snapshot loads only on the software and hardware it was made on. A cold boot records what its VM
booted with, `vm.json`: the Firecracker version and snapshot format, the host kernel, the hashes of
the guest kernel and the system drive, the drive's path, the guest architecture, the CPU model and a
hash of its flags, the host's IPv6 prefix, and the agent's protocol version. Each sleep copies that
into `meta.json`. Before the load, a wake boots cold when the Firecracker version, the snapshot
format, the host kernel, the CPU or the IPv6 prefix changed. After the load, it also boots cold when
the agent's protocol version differs, as below. The CPU matters because the guest kernel picked its
code paths from the CPU's flags at boot, and a snapshot loaded on a CPU without one of them faults
later, not at the load. That covers a cloud host whose CPU changes at a reboot, and a move to
another machine.

A `vm.json` or `meta.json` from before guest architectures reads as `x86_64`, so every sleeping imp
on an x86_64 host still restores. A snapshot of another architecture than the host's boots cold,
whatever else matches.

A new guest kernel does not force a cold boot, because the snapshot holds the kernel in memory. The
snapshot reopens the system drive by path, so impd keeps every drive file a snapshot names
([storage](../storage/storage.md#system-files)). A jailed wake binds the drive the snapshot names
into the jail, not the drive the host boots now, so after an agent upgrade the load reopens the
older drive, as an unjailed wake does in place. After the load the agent must answer with the
protocol version the snapshot recorded, or the VM is not the one that slept, and impd boots cold. So
a woken imp runs its old agent and kernel until its next cold boot.

## Wake fallbacks

A wake that cannot use its memory boots the disk cold and records why, as a `fallback` with a code:

| Code           | What happened                                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`         | The imp had no snapshot that impd could load.                                                                                                      |
| `incompatible` | The snapshot does not match this host. `part` names what differs, with its old `was` and new `now`; a CPU change is the part `cpu`.                |
| `no-room`      | The governor refused the RAM of the restore, and the cold boot fits the huge page pool. `detail` says why.                                         |
| `load-failed`  | Firecracker could not load the snapshot or resume the guest. `detail` says why, and `isOomKill` is true when the imp's memory limit killed the VM. |
| `wrong-guest`  | After the load, an agent of another version answered. `detail` names both versions.                                                                |

The VM runtime decides every fallback. `wakeVm` checks the memory against the host and restores it.
When it can't, it calls the fresh boot that the caller passed in, or throws an `UnusableMemoryError`
when the caller set `onUnusableMemory` to `fail`. The caller keeps the first admission and the fresh
boot. The wake's own steps set up the network and write the imp's row.

The fallback also holds `atMs`, the time of the fallback, and `isMemoryKept`, which says whether the
sleep memory is still on disk once the fallback ends. A fresh boot writes the disk, so impd removes
the memory once admission lets the boot run, and `isMemoryKept` is `false` in every `booted` event.
The memory stays only when no guest resumed from it and no fresh boot ran: after an
`UnusableMemoryError`, or when admission refuses the fresh boot. Once `resume` has started, the
guest may have written the disk, so impd removes the memory whatever happens next.

impd writes the fallback into the `booted` event that ends the wake
([events](../../guides/events.md#events)), and into the imp's status as `fallback`, beside
`coldBootReason`, until the imp next sleeps. A VM that will not stop is never a fallback, because it
may still hold the disk. The imp goes to `error` with its snapshot, and its row names the VM that
survived.

## What survives a sleep

Everything in the guest's memory survives: processes, tmpfs contents and
[sessions](../guest/sessions.md). TCP connections reset, since the peer saw no answer while the
guest slept. On a resume the guest closes every vsock connection, so a plain exec loses its host
side, gets SIGHUP and stops counting as a session. A session only loses its client, which can attach
again.

## Idle detection

The idle loop looks at every running imp on a short tick. An imp is active while it has any of
these:

- a host-side connection: an exec or attached console, a proxied request, an SSH connection or a
  tunnel ([the lifecycle](./lifecycle.md#what-keeps-an-imp-awake));
- an established TCP connection in the guest, from the agent's activity report, loopback aside;
- Firecracker CPU above a threshold of one core, against the near-zero an idle guest uses;
- a live lease or hold.

An imp with none of these for the idle timeout goes to sleep, unless it turned active or held by the
time the sleep takes its lock. A coding agent that waits on a model API keeps its connection open,
so it stays awake. A detached session counts only through its CPU and its connections.

The API returns two times on each imp. impd moves `lastActiveAt` on each tick that finds the imp
active, for any of the reasons above. impd moves `lastRequestAt` only when a request comes in
through the wake proxy, and on each tick while a proxied response stream or WebSocket stays open.
The API leaves `lastRequestAt` out of an imp that no proxied request has reached.

A guest that runs its own services, such as a database and a web app, holds connections and CPU on
every tick, so its `lastActiveAt` never falls behind the clock. A caller that wants to sleep such an
imp when nobody uses it, such as a preview host with one free slot, measures idle time from
`lastRequestAt` and calls sleep itself.

## Young guests

A host kernel before Linux 6.7 wakes a guest slowly when its snapshot was taken less than about a
second after the VM started. At the restore, KVM keeps the start-time TSC offset for a TSC written
that soon, the guest clock stands still until the TSC catches up, and the wake takes as long as the
guest's age at the snapshot. Upstream fixed it in 6.7 (bf328e22e472). So a user's sleep or impd's
stop waits until the guest is old enough, and gives way if the imp turns busy meanwhile. A governor
sleep never waits, because it holds admission while a boot waits on it, so its victim's next wake
may be slow. An idle sleep never meets a guest that young.
