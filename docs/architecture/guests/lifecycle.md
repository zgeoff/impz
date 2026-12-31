# Imp lifecycle

impd keeps an imp’s disk across sleep, wake and stop. To put an imp to sleep, impd saves its memory
and stops Firecracker. The guest can resume from that memory while the disk still matches it. A cold
boot uses the imp’s disk, and checkpoint rollback replaces that disk. impd coordinates the imp’s
database row, the VM process group and saved memory so it can tell which guest may write the disk
after a failure.

```mermaid
stateDiagram-v2
    creating --> running: Boot
    creating --> sleeping: Publish a memory fork
    running --> sleeping: Save memory and stop the VM
    sleeping --> running: Resume or cold boot
    running --> stopped: Stop
    sleeping --> stopped: Discard saved memory
    stopped --> running: Cold boot
```

A sleep snapshot pairs Firecracker’s machine state with guest RAM. The sleep tag marks the snapshot
that impd can try to wake. A hold keeps the files available, including when a running guest still
uses them as the base for its next snapshot. A checkpoint saves the disk at a point in time.

Read how impd makes room and picks guests to sleep in [Memory admission](memory.md). Read how impd
publishes and retains the files in [Artifacts](../storage/artifacts.md). Read how impd records and
recovers work around external effects in [Durable operations](../state/operations.md).

## The imp row and its VM

impd serializes lifecycle commands by imp ID and reads the row again under the lock. Requests that
need to start or resume an imp wait for the lock, so two requests for the same sleeping imp share
the outcome of a successful wake. When putting an imp to sleep for idleness or memory pressure, skip
the imp if its lock is held because a start can hold the lock while it waits for memory admission.
On the idle path, check for newer activity before putting the imp to sleep. Before an explicit
transition to `sleeping` or `stopped`, impd returns `LEASED` for a blocking lease unless the user
forces the command.

Keep the VM ID when teardown fails. If stopping a running imp fails, impd records `error` with the
VM ID because a surviving process can still hold the disk. The row can lag behind an external
effect. When the sleep or wake commits, impd checks the state and VM ID it expected before it writes
the new state.

## Create

impd answers a create as soon as the imp's row and the `imp.new` operation commit together. The
operation then sets up the network, copies the image's disk and boots the guest, and holds the imp's
lock throughout. If impd restarts before the guest has booted, it copies the disk again, because the
copy can be partial and the interrupted boot can have written to it.

When a create fails, impd removes the imp and everything it claimed. A failed boot leaves the imp in
`error` instead, so a person can read why. impd still removes the imp if its disk could not grow to
size, the boot was refused for RAM or ran out of time to make room, or the create was cancelled. The
operation keeps the reason in every case.

When impd can't remove the imp yet, for example because its VM won't die, the create still ends for
its caller, with the reason it first failed or was cancelled. The imp stays in `error` while impd
keeps trying to remove it, and a person can remove it too.

## Sleep and wake

impd reserves disk space for the memory write before pausing the guest because the finished snapshot
can take less space than the write needs. In `vm.sleep`, Firecracker captures RAM and machine state
while the guest is paused. The disk stays in place. The snapshot preserves guest state such as dirty
filesystem pages that the guest has yet to write to disk. impd stops the VM and publishes the
snapshot before it commits `sleeping`. If impd finds an interrupted memory write during recovery, it
discards the partial files. It can resume the original guest if the row still contains that VM’s ID
and a `running` state and there is enough room to admit the guest. Once teardown starts, impd
retries the stop during recovery.

impd can build a later snapshot on the memory a guest woke from if it can account for the pages
changed since that wake. A failed snapshot can clear Firecracker’s dirty-page log, so impd falls
back to a full capture when that log can no longer describe the difference.

Before queuing `vm.wake` for a sleeping imp, impd checks snapshot compatibility and admits the
guest. The snapshot holds the guest kernel. Keep the recorded system drive available for as long as
the snapshot needs it because Firecracker reopens that drive. Match the Firecracker version, host
kernel, snapshot format, architecture, CPU template and any recorded CPU model and flags. Match the
saved IPv6 prefix if present. Match the saved subnet if the destination host has a subnet. Remove
the sleep tag when recording the start of resume, before the guest can write the disk. Keep the hold
so impd can still use the files as a base. If the snapshot records an agent version, impd rejects a
reply from a different version. impd commits `running` after the agent replies.

When impd falls back to a cold boot before resume, it can keep the snapshot until the fresh boot
passes admission. Drop the snapshot before launching that boot because the new guest can write the
disk. If impd detects a lost network lease before recording the start of resume, it refuses the wake
and keeps the snapshot. For what happens to client attachments when the guest sleeps or resumes, see
[Sessions](sessions.md).

## Forks and checkpoint rollback

For a disk-only fork or a checkpoint of the current disk, impd wakes a sleeping guest and asks the
agent to freeze its filesystem during the copy. The saved RAM can hold writes that the disk copy
would miss. Attempt the thaw even if the copy fails. A fork from an existing checkpoint uses the
saved disk directly. impd asks the agent to reset the identity when a disk-only fork boots.

Take the disk and memory for a memory fork from the same pause of the running source. impd refuses a
checkpoint as the source of a memory fork. impd requires memory forks to be enabled. It also
requires a jail, an open namespace lease with the standard guest addresses, and an agent that can
take a new identity. In `files.capture`, impd resumes the source before it publishes the saved pair,
so storage publication does not lengthen the source’s pause. It then creates the child asleep from
that pair. During recovery, discard an interrupted capture because the fork needs a complete pair.
Snapshotting can reset the source’s agent connections and clear its dirty-page log even if the fork
later fails. impd closes those connections after a capture attempt and uses a full capture next time
if the source relied on that log.

On the child’s first wake, the snapshot still contains the source’s drive path and identity. Point
the VM at the child’s own drive before resume and keep the network lease closed to normal traffic
until the agent confirms its new identity. The agent ends inherited sessions and execs, changes the
hostname and reported boot ID, updates regular, nonempty machine ID files and attempts to reset SSH
host keys. If impd sends the last successful claim ID again to the surviving guest, the agent
returns the same boot ID, so `vm.claim-wake` can finish after an impd restart. If jails or
namespaces are disabled when impd handles the child’s first wake request, impd falls back to a cold
boot. For which traffic a lease allows while an imp takes its identity, see
[Guest networking](../network/guest-networking.md).

For checkpoint rollback, stage the replacement disk before halting the imp so a failed copy leaves
the guest as it was. Stop the VM and discard its saved memory before swapping disks because the
memory can hold cached pages and device state for the discarded disk. impd refuses rollback during
creation. After a successful swap, it cold-boots an imp that was running or sleeping and leaves a
stopped or errored imp stopped.

## Restart and adoption

On `SIGHUP`, impd waits up to its shutdown deadline for lifecycle work and leaves running VMs for
the next daemon to adopt. On `SIGTERM` or `SIGINT`, impd attempts to sleep running imps so their
memory can survive a host shutdown. A host shutdown that loses the VM before sleep completes can
lose guest RAM.

At startup impd recovers open operations before it reconciles process groups with imp rows. When
sweeping for orphans, check open operations as well as imp rows. A process group can belong to an
open operation without appearing in the imp row. impd can adopt a matching running VM even if its
agent is slow to answer. If impd finds a VM for an imp whose row shows `sleeping`, it checks the
VM’s phase and origin. It can stop a wake VM that has yet to load the snapshot and keep the snapshot
for a retry. It can adopt a guest left by an interrupted wake if it can establish that the guest
belongs to that imp. It refuses adoption if the VM appears in a boot operation or a fork is recorded
in the snapshot. If impd removed the sleep tag during wake and the VM is gone, it repairs the row to
`stopped` so the next request boots from disk.

When the watchdog is set to restart a guest that stops answering, it confirms the same VM is still
silent under the imp lock. It stops that VM before cold-booting the imp.
