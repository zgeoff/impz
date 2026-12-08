# The lifecycle

The lifecycle service owns every imp's state, and every start, sleep, wake, stop and destroy of a VM
runs through it. That includes the sleeps that the idle loop, the governor and the watchdog start in
the background. Every other part that needs a running guest, such as the API, the wake proxy, the
SSH gateway or a tunnel, asks the lifecycle for one. [Sleep and wake](./sleep-and-wake.md) covers
how a sleep and a wake run, and [the RAM governor](./ram-governor.md) covers the admission every
boot and wake passes.

## The VM runtime

Code outside `packages/daemon/src/vm/` boots, wakes, sleeps and stops a VM through `VmRuntime`, in
`vm/runtime`, and holds only a `VmHandle` for each call. It holds no pid, API socket, vsock path or
jail path, and it logs the VM ID and never a pid. The Firecracker backend sits in
`vm/backends/firecracker`: the jailer, the page handler, the cgroups and Firecracker's API client.
Only the composition root builds a backend, and an import zone in `.oxlintrc.json` fails an import
of `vm/backends` from any other code outside `vm/`.

The runtime maps a handle to the group record, resolves the imp's paths, jail, cgroup and binaries,
and calls the backend. A stop through the runtime stops every process of the VM's group and removes
its jail, and it throws `VmSurvivedError` when a process outlives the kill.

The runtime runs each lifecycle operation as the same steps in a fixed order, and no other code
calls a step:

| Operation | Steps, in order                                                                                |
| --------- | ---------------------------------------------------------------------------------------------- |
| `bootVm`  | `launch`, `configureBoot`, `resume` (starts the VM), `waitForGuest`                            |
| `wakeVm`  | `launch`, `loadMemory`, `resume`, `waitForGuest`                                               |
| `sleepVm` | `checkMemory`, `copyMemoryBase`, `pause`, `writeMemory`, `stop`, `commitMemory`, `removeGroup` |

`inspect` reads which phase a VM is in: `gone`, `launched`, `loaded`, `running`, `paused` or
`unresponsive`. `resume` does nothing for a VM that already runs.

`bootVm` runs as a durable operation of kind `vm.boot`, with the imp's ID as its target. Its params
are JSON: the VM ID, which `bootVm` mints when it queues the operation, and what the steps need to
rebuild the launch plan, such as the slot, the ID of the slot's lease, the CPU and memory settings,
the jail uid and the files the jail binds. Each step makes the cgroup and the jail again from the
params, and reads the lease by its ID for the guest's NIC, so a boot that a restart cut needs no
object from the process that began it. `bootVm` joins the operation's run and returns the VM that
the last step's result describes, or throws the error of the step that failed. The host steps'
timings stay in impd's memory.

[Durable work](../durable-work.md#operations) explains the restart rules. A restart treats the steps
of a boot as follows:

| Step                                      | Rule      | After a restart                                                                           |
| ----------------------------------------- | --------- | ----------------------------------------------------------------------------------------- |
| `launch`                                  | `unknown` | `inspect` decides: a VM that is `gone` launches again, and any other phase fails the boot |
| `configureBoot`, `resume`, `waitForGuest` | `fail`    | the boot fails                                                                            |

A failed boot undoes `launch`, which stops the VM's group and removes its record. A cold boot holds
no memory worth keeping, so a restart that cuts a boot after `launch` has committed fails it,
whether it cut a step or fell between two steps. A restart that cuts `launch` itself finds the VM
`gone`, so the boot launches again and runs every step to the end before the reconcile starts. No
imp row holds the VM of that boot, because the caller that queued it died with the old process, and
the reconcile stops it. A caller that creates the imp's disk while the VM launches hands the boot a
pending disk, which `configureBoot` waits for. After a restart nothing is pending.

A step that fails ends the operation, and what the runtime does next depends on the operation:

- A failed boot or wake stops the VM's group, and removes its record once nothing of the group is
  left. A group with a survivor keeps its record, and the operation throws `VmSurvivedError` with
  the VM ID of the group. A wake also applies the cgroup limit again.
- A failed sleep ends in one of four ways, by how far it got. `checkMemory` changes nothing, so a VM
  it refuses keeps running. A failed `stop` has begun the teardown, so its undo stops the VM again
  and never resumes the guest. A failure in `copyMemoryBase`, `pause` or `writeMemory` undoes the
  steps back to the start: the undo of `writeMemory` drops the partial memory files, the undo of
  `pause` resumes the VM, and the undo of `copyMemoryBase` applies the cgroup limit again. A failed
  limit write only logs a warning. When the resume fails, the undo stops the group, and a group that
  survives is a `VmSurvivedError` that sends the imp to `error` with its VM ID. A failure after
  `stop` leaves no VM to resume: the imp goes to `stopped`, and an OOM kill that the failure shows
  is in the row's error
  ([the sleep as an operation](./sleep-and-wake.md#the-sleep-as-an-operation)).

An import zone in `.oxlintrc.json` fails an import of `VmSteps` from outside `vm/runtime`. A boot
template restore runs the same steps as a wake
([one restore path](../../design/vm-runtime.md#one-restore-path)).

Code outside `vm/` reaches the guest agent through `VmRuntime.dialAgent`, which takes a handle and
returns an `AgentDial` that opens a connection to a guest port. The Firecracker backend does the
vsock handshake inside that call. `ImpPaths` holds the disk and snapshot paths. The sockets, run
directory, group file and jail paths sit in `vm/storage/vm-paths.ts`, and an import zone fails an
import of that file from outside `vm/`.

## States

An imp is in one of five states. A transition table holds the legal moves, and any other move fails
with `INVALID_STATE`. The database's state write checks the table itself, so nothing moves an imp
past the table. Every state write but one liveness repair takes a record read under the imp's lock.
A destroy works from every state and is no transition: it removes the imp. Like every other call, it
is refused with `MOVING` while the imp is moving between hosts.

```mermaid
stateDiagram-v2
  [*] --> creating
  creating --> running
  creating --> sleeping
  creating --> stopped
  creating --> error
  running --> sleeping
  running --> stopped
  running --> error
  sleeping --> running
  sleeping --> stopped
  sleeping --> error
  stopped --> running
  stopped --> sleeping
  stopped --> error
  error --> running
  error --> stopped
```

A create writes the imp's row as `creating`, clones its disk from the image and boots it. A create
that asks for no start, such as a move's received copy or a restored backup, goes to `stopped` once
its disk is ready. That move belongs to the create alone, so a stop refuses an imp that is still
`creating`. A [memory fork](./sleep-and-wake.md#a-memory-fork) takes its new `creating` imp to
`sleeping` in the fork's commit step, and the table opens that edge to it alone. A create that the
governor turns away deletes the row again, so a refused create leaves nothing behind. A warm move's
commit takes its received copy from `stopped` to `sleeping`, onto the memory it brought. The table
opens that edge to the commit alone, so a sleep refuses a stopped imp. `running` means a VM is up
and its agent answered. `sleeping` means the VM is gone and a committed memory snapshot is on disk.
`stopped` means there is neither, and the next use boots the disk cold. `error` holds an imp whose
create or boot failed in a way impd could not undo, or whose VM would not stop, and a start or a
stop takes it out of `error`.

Anything that needs a VM wakes a sleeping imp and boots a stopped one: an exec, a console, a proxied
request, an SSH login, a tunnel, a service change, a checkpoint and a lease. A stop frees the imp's
RAM and its snapshot. It does not keep the imp off, because the next request boots it again.

## The lock

Each imp has one lifecycle lock, a FIFO queue in impd's memory keyed by the imp's ID. Every boot,
sleep, wake, stop and destroy of one imp runs under it, so two calls never change one imp's VM at
once, and a second wake that queues behind the first finds the imp running and returns. Under the
lock the caller gets the imp's record read again, as a type only the lock module can make, and the
VM operations take only that type. So no boot, sleep or wake can run without the lock. A create
holds the new imp's lock before it writes the row, so nothing else reaches the imp first.

One state change runs outside the lock: a liveness repair. A read that finds an imp's VM dead, or
its snapshot lost, marks it stopped with a conditional update, and skips the repair while the imp's
lock is taken, so it never hides a VM that a start under the lock just booted. The conditional
update calls the database's state write directly, without the lock's wrapper, and so checks the same
table.

The repair also records why the VM died, when impd can tell. A VM that its memory limit killed is
named as such. A VM lost after a kernel oops is named as an oops and kept off its disk until the
host reboots, because an oops keeps every hold its dead task had, and a hold on the disk's dataset
lasts until the reboot clears it. impd reads the kernel's taint flag for an oops at start and at
each repair of a lost VM. It blames the oops only after it saw the flag go from clear to set,
because a VM that ran when impd started had already outlived any earlier oops. It also blames it
only for a VM that was running when impd first read the flag set, because a VM that booted or woke
later never met the oops.

An oops kills one thread and not its process, so a Firecracker can outlive the oops that hit it and
die much later. impd therefore blames the oops only on the VM whose Firecracker owned the killed
thread: it reads the thread's id from the oops header in the kernel log and matches it against the
threads the resource sampler saw in each VM. It keeps that match after the VM leaves the sampler, so
a VM lost later is judged against it. The log gives the thread's id in the host's PID namespace, so
impd matches only when it runs in that namespace: inside a container, the same number can belong to
another thread. When impd runs elsewhere, cannot read the oops from the log, or finds that no VM
owned the thread, any VM may hold the disk, so impd blames the oops on every VM lost after it that
was running when impd first read the flag set.

While the imp holds the oops, impd refuses a start or a wake of it with an error saying the host
needs a reboot ([a kernel oops](../../guides/operations.md#a-kernel-oops)). The hold lives in the
imp's record with the kernel's boot id, so it outlasts the reboot that freed the disk. At start impd
clears every hold when it reads the flag clear, because only a reboot clears the flag. It also
clears a hold that records another boot's id, whatever the flag reads, because an oops in another
task between the reboot and impd's start sets the flag again without holding the imp. A read that
fails or finds no taint mask does not prove a reboot, so a hold of this boot stays, and impd refuses
a start or a wake of the held imp until a read finds the flag clear. A hold without a boot id, from
an impd that did not record one or could not read it, waits for a clear read too.

Background work never waits for a lock. The idle loop, the governor, the watchdog and the memory
controller try the lock and skip the imp when anything holds it or waits for it. The governor holds
its own admission lock while it sleeps imps, and a boot waiting for admission holds an imp's lock,
so a governor that waited for imp locks could deadlock with that boot.

The lock also gates moves. While an imp is marked as moving between hosts, the lock refuses every
call with `MOVING`, by name or by ID, except the move's own steps and impd's start-up repair
([moves](../storage/moves.md#one-live-copy)). The refusal sits in the read under the lock, so no
caller depends on the order in which the move writes its mark. A background try finds a moving imp
held and skips it, and impd's start-up repair reaches a moving imp as its move does, because the
moves recover only after it. Every operation under the lock joins the storage gate too, so the
storage sweep never takes a disk that an operation is about to name
([disk space](../storage/disk-space.md#the-sweep)).

## What keeps an imp awake

impd counts the host-side connections to each imp: exec sessions, attached consoles, proxied
requests and WebSockets, SSH connections and tunnels. An exec counts its session before it asks for
the wake, so no background sleep slips in between. The idle loop adds what the guest reports: open
TCP connections and real CPU work ([idle detection](./sleep-and-wake.md#idle-detection)).

A lease keeps an imp awake on purpose. Each lease belongs to one caller, by its principal, has a
label and an end, and an acquire wakes or boots the imp. The imp's hold is the latest end of its
live leases, and the idle loop and the governor both skip a held imp. A lease taken through the
lease API also blocks a user's sleep or stop, which fails with `LEASED` unless the caller passes
`force`, which ends the leases. The `hold` label that `impz hold` writes keeps the imp awake but
never blocks a sleep or stop. Nothing renews a lease for its holder: a holder that dies leaves its
lease to run out at its end, and deleting a token ends none of its leases.

A builder imp, which runs one image build, never sleeps in the background, because its build would
stall until a wake.

## The watchdog

The idle loop asks every running agent for its activity, and the watchdog counts the answers. An
agent silent past the watchdog's timeout gets one longer ping. A silence that outlasts it is
reported in the log and in each imp's listing, and an answer or a lifecycle operation on the imp
clears it. What happens next is the owner's choice. The default only reports, because the proxy
reaches the guest's servers without the agent, so a deaf agent can still serve. A restart kills the
VM and boots the disk cold, and a snapshot first keeps the VM's memory for a post-mortem. A recovery
takes the imp's lock with a try, as a background sleep does, and the recoveries back off and stop
after a few in an hour, so a guest that hangs on every boot does not loop.

## Stop and destroy

A stop asks the agent to shut the guest down, kills Firecracker if it outlives a grace period,
removes the jail and the imp's cgroup, and drops its snapshot. A destroy kills the VM and its jail,
then removes the cgroup, releases the slot's lease (which removes the tap and drains the state
services keep for it, as [networking](../network/networking.md#slot-leases) says) and removes the
files, and deletes the row last. So a destroy that a crash cuts short leaves its row, which records
what is left, and the next destroy finishes it.

A caller names the imp to destroy, and can pass the ID it read for that imp too. Between that read
and the destroy, another caller can destroy the imp and make a new one under the same name. impd
takes the lock of the imp that holds the name, and then compares its ID with the ID the caller
passed. When the two differ, impd keeps the imp and fails with `CONFLICT`. Because the compare runs
under the lock, another call cannot replace the imp between the compare and the destroy. A move from
another host keeps the imp's ID, and so does a restore of a backup when no other imp holds that ID.
When either brings the imp back under its name, the IDs match and impd destroys it.

## impd's own stop

impd closes a shutdown gate before it stops, and after that no VM boots or wakes: those calls fail
with `SERVICE_UNAVAILABLE`, and a create cut short goes to `error`. The signal that stops impd
decides what happens to the VMs:

- **SIGTERM or SIGINT** sleeps every awake imp, so a container restart keeps every imp's memory. The
  pass covers sleeping and stopped imps too, since one may be waking or booting under its lock, and
  it runs them together, bounded by the host's sleep slots.
- **SIGHUP** sleeps nothing. It waits for the wakes and boots under way, so none leaves a
  Firecracker that no record names, and exits with every VM running.

The whole stop runs against one deadline. If the sleep pass runs out of it, impd exits without
closing the database, since a sleep may still be writing to it.

## Recovery after a restart

The locks, the governor's reservations and every counter are in memory, so a new impd starts from
the database and the processes it finds. Firecracker runs detached, and impd finds each VM by the
API socket in its argv and its pid file. A jailed process can put any socket in its argv, so impd
takes a process as an imp's VM only when it runs as that imp's jail uid, as root for an unjailed VM,
or in that imp's cgroup. A jail can change none of those, so it cannot get another imp's VM killed
or its snapshot dropped.

Each VM has a handle, a VM ID that impd mints before the spawn and stores on the imp row. Impd also
writes a group record, `run/group.json` in the imp's directory, that names the VM's processes by pid
and start time, so a pid that comes round again is not taken for the VM.

A VM that an older impd started has a pid file and no record, and its imp row holds its pid in place
of a VM ID. The migration that drops the row's pid keeps that pid in a table only the VM runtime
reads. At the next start, impd adopts the VM only when it passes the ownership check above and its
pid matches the kept pid, then gives it a record and a new VM ID, which the imp row takes in the
write that ends the adoption. Impd empties the table once the startup reconcile ends. A second
restart reuses the ID in the record.

Impd trusts a record only when it owns the file alone and the record names that imp and its socket,
because the jail's uid owns the run directory. A template build gets a record too, while it runs.
Stopping a stray process on an imp's socket leaves the record of the imp's own VM in place.

impd resumes every operation that a restart cut before it settles any imp, and waits for each to
end. One operation stays open: an undo that finds a VM that will not stop leaves its operation open,
and the settle below sets that imp to `error` with the VM ID. A cut boot has then either failed and
stopped its VM, or run to the end with a VM that no imp row holds. impd then finds every group: the
runtime lists each imp's run directory, so it finds a VM whose imp row never committed, and it stops
any other process on that imp's socket. impd then settles each imp under its lock:

- A VM that has no record and that the ownership check above does not match to an imp is killed: a
  second VM on one imp's socket, a VM on a stopped imp's socket, or a VM of an imp with no row.
- A running imp with a live VM is adopted as it is. A paused VM of a running imp is one that an
  older impd's cut sleep left, or one whose rolled back sleep found no room for its RAM: impd
  resumes it once admission has room.
- A group that a cut boot left runs no guest of any imp. A boot that recovery ran to its end holds a
  VM that no imp row names, and impd stops it with the rest of the strays above. A group that a boot
  left beside a sleeping imp goes to `stopped`, with its snapshot removed. A group record beside a
  sleeping imp with no live process, which a sleep killed between its commit and the record's
  removal leaves, adopts nothing, so the imp keeps its snapshot.
- A running imp with no live VM is marked `stopped`, and its next use boots cold. The exception is
  an imp whose snapshot is newer than the last activity on its row: impd died between the snapshot's
  commit and the row's update, so the imp is marked `sleeping` and keeps its memory.
- A wake that a restart cut has run to its end already ([wake](./sleep-and-wake.md#wake)). A wake of
  an older impd is settled from its snapshot's state, which may keep the snapshot and leave the imp
  `sleeping` ([spent memory](./sleep-and-wake.md#spent-memory)). A VM that a boot operation or a
  boot template restore launched beside a sleeping imp is no wake's guest: impd stops it, and the
  imp goes to `stopped`.
- A VM that an open operation holds in its params stays, whatever its imp's row says. The
  operation's undo owns it.
- A `creating` imp goes to `error`, and its VM is killed.
- Half-written snapshot and identity files go, and so do the jails and cgroups of imps that no
  longer exist.

After it settles the imps, impd stops every group whose VM ID no imp row holds and no open operation
holds in its params. An operation that is undoing is open, so impd never stops a group that an undo
still owns. A crash after a boot succeeds and before the imp's row names its VM leaves such a group,
and this stop removes it. The template build, the template restore and the wake of an adopted VM
cannot be live at that point, because impd has only just started and only the settle starts a wake.

A VM that will not die never keeps impd from starting: impd logs it and goes on. Where it is a
running or creating imp's own VM, the record keeps its VM ID, so the next start or destroy kills it
again. Sleeping imps stay asleep, and each wakes on its next request.
