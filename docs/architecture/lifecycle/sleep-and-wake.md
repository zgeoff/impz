# Sleep and wake

A sleep writes an imp's whole memory to a snapshot on disk and ends its Firecracker process, so the
imp holds no RAM. A wake starts a new Firecracker that loads the snapshot, and the guest goes on
with every process where it was. An imp sleeps when the idle loop finds it idle, when the
[RAM governor](./ram-governor.md) needs its room, when a caller asks, or when impd stops on a signal
that sleeps its VMs ([lifecycle](./lifecycle.md)). The [lifecycle](./lifecycle.md) runs each sleep
and wake under the imp's lock.

## Sleep

A snapshot is a `sleep` artifact: the VM state and the memory file as its parts, and a `meta` record
of the snapshot's identity, sessions and services. The imp's `sleep` tag names the artifact that a
wake loads, and the tag moves to a new artifact in the same transaction that creates it, so a crash
leaves the imp with the old snapshot or the new one, never a mix. A wake takes the tag off when its
`resume` step starts ([Wake](#wake)). A sleep artifact has no `parentId`, because each sleep's
memory file is whole and shares blocks with the previous one when the filesystem can.

1. Under the imp's lock, impd first holds room on the disk for the whole memory, since the memory
   file is written at full size before its zero pages become holes. When the disk cannot take it,
   the imp stays awake and the sleep fails with `DISK_FULL`
   ([disk space](../storage/disk-space.md)).
2. An elastic guest gives back the memory it can spare, so the snapshot is smaller
   ([elastic memory](./elastic-memory.md#sleep)). impd reads the guest's sessions and services one
   last time, for the listings of a sleeping imp ([sessions](../guest/sessions.md)).
3. It waits for one of the host's sleep slots. A snapshot pushes the whole memory file through the
   host's page cache, and a few at a time keep a burst of sleeps from flooding it.
4. It pauses the VM and has Firecracker write a snapshot into a staging folder in the imp's snapshot
   folder, where the jail can write: a full snapshot for a VM that booted, and a diff snapshot for a
   woken one, except in the cases under [woken VMs](#the-sleep-of-a-woken-vm). If the snapshot
   fails, impd deletes the staging folder and resumes the VM, and the imp stays awake, except in the
   cases that [the operation](#the-sleep-as-an-operation) lists.
5. It kills Firecracker. The VM is paused and its state is on disk, so nothing needs a clean
   shutdown.
6. It digs holes in the memory file where the guest's pages are zero, flushes the files and their
   directory, and makes the staging folder the new `sleep` artifact. One transaction inserts the
   artifact with its `meta`, moves the imp's `sleep` tag to it and drops the wake's hold on the
   memory the guest woke from. The transaction that ends the step sets the imp's row to `sleeping`.
   Last, the `removeGroup` step removes the VM's group record and its jail
   ([the operation](#the-sleep-as-an-operation)).

impd never writes into a memory file a VM has mapped. A woken VM maps its memory file privately and
faults pages in from it, so the next sleep always writes a new artifact.

The tap stays across a sleep, because the snapshot records its name, and a container restart, which
removes every tap, makes it again before the next wake.

### The sleep as an operation

`sleepVm` queues the `vm.sleep` operation with the imp's ID as its target and joins its run. The
params are JSON: the VM ID, the placement, the snapshot paths, the size the guest holds plugged, and
what the imps layer read before the sleep for the artifact's `meta` and the `slept` event, such as
the sessions, the services, the RAM size and the boot identity. A sleep that only writes a snapshot,
such as the watchdog's, has none of that and commits no artifact. Each step makes the cgroup again
from the params and reaches admission and the cgroup's kill count through the same dependencies as a
wake, so a sleep that a restart cut finishes without the process that queued it.

[Durable work](../durable-work.md#operations) defines the restart rules. A restart treats the steps
of a sleep as follows:

| Step             | Rule    | After a restart                                                                            |
| ---------------- | ------- | ------------------------------------------------------------------------------------------ |
| `checkMemory`    | `rerun` | the step runs again, and changes nothing                                                   |
| `copyMemoryBase` | `rerun` | the step writes the staging folder again, and gives the cgroup limit back when it fails    |
| `pause`          | `rerun` | the step pauses again, and skips a VM that is paused already                               |
| `writeMemory`    | `fail`  | the sleep fails and rolls back                                                             |
| `stop`           | `rerun` | the step runs again, and a stop of a gone VM does nothing                                  |
| `commitMemory`   | `rerun` | the step finds the artifact that the first run made, or makes it, and writes the row again |
| `removeGroup`    | `rerun` | the step removes the group's record and its jail, and leaves a group that is gone alone    |

A sleep that a restart cut in any step but `writeMemory` finishes as `sleeping` once impd starts,
before the reconcile runs. A sleep cut in `writeMemory`, or between `pause` and `writeMemory`, rolls
back. The undo of `writeMemory` removes the staging folder and marks the memory the VM woke from as
unfit for a diff: it writes `mem.base-lost` beside the imp's `mem.touched`, and the next sleep takes
a full snapshot. The undo of `pause` resumes the VM once admission has its RAM, and admission may
not sleep other imps for it. The imp stays `running`. Three cases leave the VM paused or stopped:

- When the imp's row is not `running` with that VM, the undo leaves the VM paused, so no guest
  writes the disk.
- When admission has no room, the undo leaves the VM paused and succeeds. The startup reconcile
  resumes it once admission has room.
- When the resume fails, the undo stops the VM. A VM that neither resumes nor stops is a
  `VmSurvivedError`, and the imp goes to `error` with its VM ID. When that happens in a recovery,
  the sleep stays open, and the startup reconcile sets the imp to `error` with the VM ID.

A `stop` that fails has begun the teardown, so its undo stops the VM again and never resumes the
guest. A VM that will not stop leaves the pause on it, and the imp goes to `error` with its VM ID.

A sleep that fails after `stop` removes the staging folder, sets the imp to `stopped` and shows an
OOM kill in the row's error. The kill count that `copyMemoryBase` saved in its undo record, read
before the lift of the limit, is what a later count of the imp's cgroup is compared with. A sleep
that a restart cut and whose VM the limit killed has no caller to report it, so the undo of
`copyMemoryBase` sets the imp to `stopped` with that error.

The imps layer keeps what sits around the operation: the wait for a young guest, the sleep slot, the
release of admission, the list of the blocks the page handler served, the memory warm-up and the log
line. A sleep that recovery finished skips the list, the warm-up and the log line, so its next wake
on huge pages reads cold.

### A memory fork

A fork of a running imp with `memory: true` takes a snapshot as a sleep does, but the source keeps
running: impd pauses it, writes the memory into a `sleep` artifact of the new imp, clones its disk,
and resumes it. The new imp ends the operation `sleeping`, and its first wake is a claim wake that
gives the guest a new identity ([memory forks](../../design/vm-runtime.md#memory-forks)). The fork's
first wake writes `restoredFrom: 'fork'` in the detail of its `woke` event, which `impz explain`
prints as a restore from a memory fork. The snapshot costs the source its vsock connections. A
source that tracks dirty pages also loses its dirty page log, so its next sleep takes a full
snapshot. A source on huge pages tracks none, and its next sleep takes a diff.

### The sleep of a woken VM

A woken VM takes a diff snapshot, which writes only the pages the guest wrote since the wake. A full
snapshot of a woken VM reads every page it never touched back from the old memory file, one disk
read per page, so its sleep takes as long as the whole memory takes to read. The wake loads the
snapshot with KVM's dirty page log on, and KVM spends guest CPU time recording each page the guest
writes.

Before the pause, impd copies the `mem` part of the artifact the guest woke from into the staging
folder, with holes kept as holes and blocks shared where the filesystem clones them. The VM never
writes into the file it maps, so the copy is whole while the guest runs. Firecracker then writes the
dirty pages over the copy, and the new file holds the full memory, as a full snapshot would. A VM
that tracks no dirty pages, such as one that booted cold or restored a template, takes a full
snapshot, with one exception: a guest on huge pages tracks none either, but finds its written pages
another way and takes a diff ([huge pages](./huge-pages.md#sleep)). If the copy fails, impd also
takes a full snapshot, which writes every page over what the copy left.

A snapshot clears Firecracker's dirty page log, and a later diff would miss the pages that log held.
A diff snapshot can fail after the log is cleared, and a memory fork's snapshot clears it from a
source that tracks dirty pages even when it succeeds. So when any snapshot fails, and before a
memory fork snapshots such a source, impd writes `mem.base-lost` for the artifact the VM woke from,
before it resumes the VM. The next sleep sees the marker, copies nothing and takes a full snapshot.

## Wake

1. impd reads the imp's `sleep`-tagged artifact and checks its `meta` against this host
   ([snapshot identity](#snapshot-identity)). With no tagged artifact, or one this host cannot load,
   the wake boots the disk cold instead. A snapshot that a guest already resumed from has no tag, so
   it never loads again ([spent memory](#spent-memory)). impd holds the artifact for the imp while
   the wake runs, so retention never takes it.
2. It sets up the imp's cgroup and asks the governor for room: the larger of what the VM owned at
   its sleep and a floor for a fresh wake. When the budget has no room, the imp stays asleep with
   its snapshot. When the imp can boot on the huge page pool instead, it boots cold there, as the
   `no-room` fallback.
3. Once the wake is admitted, impd sets up the slot's lease where the lease needs it, as
   [a guest's namespace](../network/networking.md#a-guests-namespace) lists, and queues the wake as
   a durable operation of kind `vm.wake` ([below](#the-wake-as-an-operation)). The operation starts
   Firecracker in the jail on that lease's tap and loads the snapshot as the first API call, paused.
4. The operation's `resume` step starts. In the transaction that marks the step started, impd takes
   the `sleep` tag off the artifact. The imp's hold stays, because the guest's next sleep builds its
   diff on this memory. From here the guest may run and write its disk. The step asks the governor
   for room again, seals the jail, so no guest code runs while the VM can still change its files
   ([isolation](../isolation.md#the-jailer)), and resumes the VM.
5. The `waitForGuest` step pings the agent until the agent answers, and sends it the host's clock.
   Without that, the guest clock stays behind by the time asleep: the guest's clocksource keeps
   counting from where the snapshot stopped. The wait's deadline is long enough for a guest on huge
   pages whose memory file is cold
   ([the warm after a sleep](./huge-pages.md#the-warm-after-a-sleep)): its handler reads each block
   from disk before the guest can answer.
6. In the transaction that ends that step, impd sets the imp's row to `running` with the new VM ID.

A wake that carries a claim, a new identity for the guest, runs as the operation `vm.claim-wake` on
a `claiming` lease. Its first four steps are the wake's, except that `waitForGuest` keeps the boot
ID it saw and does not set the row to `running`. A fifth step, `claimGuest`, sends the agent
`Reidentify`, checks that the boot ID changed, opens the lease, and only then sets the row to
`running`. A guest that keeps its old boot ID fails the claim as `wrong-guest`: the lease stays
`claiming`, and the wake falls back as the next paragraph says.

If the load, the jail's seal or the agent fails, impd kills the new VM and boots the disk cold. When
the failure came after the resume started, impd drops the snapshot: the guest may have run and
written its disk, so the snapshot no longer matches it. The disk is always the truth, and a lost
memory is the cost. When the failure came before the resume, no guest ran from the snapshot, so it
stays until the cold boot runs, and when the budget turns the cold boot away, the imp stays asleep
with it.

### The wake as an operation

`wakeVm` queues the `vm.wake` operation with the imp's ID as its target and joins its run. The
params are JSON: the VM ID, the placement, the read-only files, the huge page choice, the artifact's
ID and part paths, the ID of the slot's lease and the agent version the snapshot recorded. Each step
makes the cgroup and the jail again from them, and a step that needs the guest's NIC reads the lease
by its ID. A step that finds the lease gone, retiring or held by another imp fails the wake and
boots nothing fresh. The wake keeps the sleep memory when `resume` has not started, and otherwise
the memory is spent ([spent memory](#spent-memory)).

A step reaches admission and the cgroup's kill count through dependencies that the composition root
gives the runtime, keyed by the imp's ID, so a wake that a restart cut runs without the closures of
the process that queued it. A wake that a restart cut never boots cold: it finishes, or it fails and
the imp's next wake boots cold.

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
- When `resume` started, impd releases the memory, which retention then removes, and the imp goes to
  `stopped`, with a next boot that records the cause `wake_fallback`. A live wake does this through
  its fallback boot. After a restart, the reconcile does it ([spent memory](#spent-memory)).

A wake whose lease a release took after `resume` started is the same case: it boots nothing fresh,
and the imp goes to `stopped` with `wake_fallback`. A fallback that boots a template restores it as
a cold boot does, and a restore that succeeded before its row committed is stopped at the next start
([boot templates](./boot-templates.md#restore)).

A VM that will not stop is never a fallback. The operation stays open, the live wake throws
`VmSurvivedError`, and the imp goes to `error` with the VM ID of the group.

### Spent memory

The `resume` step's start write removes the `sleep` tag from the artifact it restores, and the imp's
hold keeps the artifact. A sleeping imp whose hold has no tag had a wake cut after the resume began,
so its guest may have written the disk. The reconcile releases the hold, sets the imp `stopped` and
records the next boot as `wake_fallback`, and retention removes the memory. A wake that was cut
before its resume left the tag in place, and the reconcile only releases the hold.

At startup, before the reconcile, impd turns the snapshot folder an older impd left into an artifact
in place, with no copy. A folder with a whole `meta.json` becomes the imp's tagged `sleep` artifact
under the key `<impId>/sleep`, when the imp is asleep or is receiving a warm move. Any other folder,
including one with a `meta.json.loading`, holds memory that no wake may load, and impd removes its
files. A second run finds the rows of the first.

A migration ends the column that an older impd used to mark spent memory. It stops each sleeping imp
whose mark lies within a minute of its sleep and records its next boot as `wake_fallback`, so the
import removes that imp's memory.

## Snapshot identity

A snapshot loads only on the software and hardware it was made on. A cold boot records what its VM
booted with, `vm.json`: the Firecracker version and snapshot format, the host kernel, the hashes of
the guest kernel and the system drive, the drive's path, the guest architecture, the CPU model and a
hash of its flags, the host's IPv6 prefix, and the agent's protocol version. Each sleep copies that
into the artifact's `meta`. Before the load, a wake boots cold when the Firecracker version, the
snapshot format, the host kernel, the CPU or the IPv6 prefix changed. After the load, it also boots
cold when the agent's protocol version differs, as below. The CPU matters because the guest kernel
picked its code paths from the CPU's flags at boot, and a snapshot loaded on a CPU without one of
them faults later, not at the load. That covers a cloud host whose CPU changes at a reboot, and a
move to another machine.

A `vm.json` or `meta` from before guest architectures reads as `x86_64`, so every sleeping imp on an
x86_64 host still restores. A snapshot of another architecture than the host's boots cold, whatever
else matches.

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
boot. The caller sets up the slot's lease after admission and before it queues the wake, and the
wake's own steps write the imp's row.

The fallback also holds `atMs`, the time of the fallback, and `isMemoryKept`, which says whether the
sleep memory is still on disk once the fallback ends. A fresh boot writes the disk, so impd drops
the memory once admission lets the boot run, and the `booted` event says `isMemoryKept` is `false`.
The `Fallback` that `wakeVm` returns says what was on disk when it decided, so it is `true` for a
check that failed before the VM launched. The memory stays only when no guest resumed from it and no
fresh boot ran: after an `UnusableMemoryError`, or when admission refuses the fresh boot. Once
`resume` has started, the guest may have written the disk, so impd removes the memory whatever
happens next, a failure on the lease included.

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
- Firecracker CPU above `IMP_IDLE_CPU_PERCENT` of one core (10 by default), against the near-zero an
  idle guest uses;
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
