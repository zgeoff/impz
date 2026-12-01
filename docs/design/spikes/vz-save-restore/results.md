# vz save and restore results

These are the figures behind the [spike's answer](./README.md#answer), one section per check of
[the spike](../../macos/vz-runner.md#the-spike). Checks 1, 2, 3, 9 and 10 pass, so the spike passes.

## Setup

The host is an Apple M4 with 16 GiB of memory, on macOS 15.6.1 (24G90). OrbStack and about a dozen
other apps ran beside the spike, so the host had about 3.5 GiB free or inactive, and it was using
swap.

| Part         | Version                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------- |
| Helper       | `imp-vz` 0.1.0-spike, Go 1.27.4, Code-Hex/vz v3.8.0, signed ad hoc with `imp-vz.entitlements` |
| Guest kernel | Linux 6.1.188 arm64 `Image`, from the `arm64-guest` artifact of CI on main at `abd46a89`      |
| System drive | `imp-system-arm64.squashfs` from the same artifact, with imp-agent 0.21.0                     |
| User disk    | an 8 GiB sparse ext4 file holding `images/base` built for `linux/arm64`                       |

Every guest has 2 vCPUs, its user disk as `/dev/vda`, the system drive as `/dev/vdb`, one
file-handle NIC with the MAC `06:00:0a:00:00:02`, vsock, a traditional balloon, a virtio console and
an entropy device. Both disks attach with full synchronization. The NIC's other end is a stub in the
helper that answers ARP and ICMP echo for the gateway, `10.0.0.1`, and drops every other frame.

To get the guest parts, download the `arm64-guest` artifact of a CI run on main with
`gh run download <run id> -n arm64-guest`. To build the user disk, build `images/base` with
`docker build --platform linux/arm64`, export a container of it with `docker export`, and run
`mkfs.ext4 -d <tree> user.ext4` on the tree in an arm64 Ubuntu container.

[`run-spike.sh`](../../../../host/imp-vz/spike/run-spike.sh) runs checks 1, 2, 3, 4 and 6. The other
checks ran by hand with the driver's subcommands, listed at the top of
[`spike/main.go`](../../../../host/imp-vz/spike/main.go).

## Check 1: boot

A 1 GiB and a 4 GiB guest each boot, and the agent answers its first ping 450 ms after the start
call. The guest sees the user disk as `/dev/vda` and the system drive as `/dev/vdb`, and `eth0` has
the configured MAC.

## Checks 2 and 3: save, restore and resume

The driver started a counter loop in its own session in the guest, recorded its PID, its count and
the boot ID, paused and saved the VM, killed the helper with `kill -9`, and restored the save in a
new helper. The new helper took its configuration, machine identifier included, from the `config`
file the save wrote.

In each of the 5 restores, the counter's process kept its PID and went on counting from where it
stopped, the boot ID stayed the same, the agent answered on vsock, and the guest pinged the gateway.
A save followed by a resume in the same helper kept the guest running: the counter went from 22 to
25 over the save.

## Check 4: times

| Guest                           | Save file | Save    | Restore |
| ------------------------------- | --------- | ------- | ------- |
| 1 GiB, idle, about 130 MiB used | 72 MiB    | 411–503 | 254–804 |
| 1 GiB, 450 MiB touched          | 528 MiB   | 824     | 1,334   |
| 4 GiB, idle                     | 95 MiB    | 1,447   | 712     |
| 4 GiB, 1.5 GiB of random data   | 1,612 MiB | 3,247   | 4,665   |

Times are in milliseconds, from the helper's API call to its answer. The two 1 GiB idle runs give
the range. During the last run, the host had 3.4 of its 4 GiB of swap in use, which slows the
restore.

The save file holds the guest's touched pages only, already compressed: the idle 4 GiB guest saves
to 95 MiB. Restore time grows with the file, so the restore call reads the whole file before it
answers. Right after the 4 GiB restore, the guest process's footprint read 4,152 MiB, the guest's
full size.

## Check 5: which process holds the guest's RAM

The helper read both processes with `proc_pid_rusage`. The guest filled 450 MiB of `/dev/shm` with
random data in the user's container, deleted it, then the balloon's target went to 400 MiB and back
to 1,024 MiB.

| Step                     | Helper footprint | Guest process footprint | Guest process resident |
| ------------------------ | ---------------- | ----------------------- | ---------------------- |
| Booted                   | 19 MiB           | 324 MiB                 | 256 MiB                |
| Guest holds 450 MiB      | 19 MiB           | 777 MiB                 | 720 MiB                |
| Guest deleted it         | 19 MiB           | 777 MiB                 | 721 MiB                |
| Balloon target 400 MiB   | 19 MiB           | 777 MiB                 | 273 MiB                |
| Balloon target 1,024 MiB | 19 MiB           | 777 MiB                 | 245 MiB                |

The `com.apple.Virtualization.VirtualMachine` process holds the guest's memory and runs its vCPUs:
its CPU time rose with the guest's work, and the helper's stayed at 0.04 s. Its `phys_footprint`
rises as the guest touches memory and never falls, not even when the balloon hands memory back. Its
resident size falls with the balloon, and it also falls when macOS compresses or swaps the guest's
pages: right after the 4 GiB restore it read 593 MiB for a guest holding 1.5 GiB.

The guest process has no link to the helper that the helper can read, such as a parent PID: its
parent is `launchd`. The helper finds its own by listing the guest processes before it creates the
VM and again after.

## Check 6: NIC swap

The helper replaced the running VM's NIC attachment with a new file-handle attachment on a new
socketpair, through `VZNetworkDevice.attachment` on the VM's dispatch queue. The guest pinged the
gateway through the new socketpair at once, with no change inside the guest. Code-Hex/vz v3.8.0 has
no binding for that property, so [`native.go`](../../../../host/imp-vz/native.go) reads the VM's
Objective-C object and queue out of the binding's unexported fields and calls the framework itself.

## Check 7: RAM after a helper exits

With the guest holding about 780 MiB, the spike killed the helper with `kill -9` and polled the
guest process and the host's free pages every 70 ms. The guest process had exited by the first poll,
7 ms after the kill, and the host's free memory rose by about 820 MiB by the second poll, at 76 ms.

## Check 8: zero pages in a save file

A 72 MiB save file holds no zero block of 4 KiB or 16 KiB, and `zlib` at level 1 can't shrink it, so
the file is compressed. A 528 MiB save file holds no zero 4 KiB block either. There is nothing to
punch.

## Check 9: clone after `fsfreeze`

The driver wrote a marker file to the user disk, sent the agent's `freeze`, cloned the disk file
with `cp -c`, which calls `clonefile`, and sent `thaw`. The clone took 7 ms. `e2fsck -fn` on a copy
of the clone found no errors and the state `clean`. A second VM booted from the clone, mounted it
with no journal recovery in its kernel log, and read the marker.

## Check 10: the entitlement

Every save in this spike came from a helper signed ad hoc with only
`com.apple.security.virtualization`, and none failed. The private `com.apple.private.virtualization`
entitlement isn't needed.

## What changes in the designs

- [vz runner](../../macos/vz-runner.md): admission stops counting a VM's memory once its guest
  process exits, and the helper needs a binding for the NIC swap that Code-Hex/vz lacks.
- [Host resources](../../macos/host-resources.md): neither `phys_footprint` nor the resident size of
  the guest process tracks the guest's memory. `phys_footprint` misses the balloon, and the resident
  size misses compressed and swapped pages.
- [imp-net](../../macos/imp-net.md): after an `imp-net` restart, impd gives each running VM a new
  socketpair, and restarts no VM.
- [APFS storage](../../macos/apfs-storage.md): impd never punches holes in a save file.
- [vm runtime](../../vm-runtime.md): a saved VM resumes, so `forks` on `vz` waits only on a restore
  onto a disk at another path.

## Untested

- **A restore with another MAC.** A wake into another slot keeps the MAC, because every guest uses
  the lease link's MAC, so nothing depends on it yet.
- **A restore onto another disk file path.** A fork or a move restores a save with a cloned disk at
  a new path. Before building forks, run a restore whose `config` holds a clone of the disk at a new
  path.
- **A restore with another machine identifier.** Apple documents that it fails. The spike always
  reused the saved one.
- **A restore on another Mac, or after a macOS update.** A move between Macs and a wake after an
  update depend on it. Until a run shows a restore across builds, the `vz` backend treats a
  different `MemoryIdentity.hostBuild` as incompatible, and the wake boots fresh.
- **Times on an idle host.** Every run shared the host with other apps, and the largest run hit
  swap. Rerun check 4 with at least 8 GiB free before setting a wake-time target.
