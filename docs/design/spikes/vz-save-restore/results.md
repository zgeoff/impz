# vz save and restore results

Read this for the method and the figures behind the [spike's answer](./README.md#answer). The spike
checks that impd, imp's host daemon, can save a guest VM's memory to a file and restore it on macOS,
where `vz`, impd's backend on Apple's Virtualization.framework, runs each VM. impd uses that to
sleep an idle imp and wake it later. Each section covers one check of
[the spike](../../macos/vz-runner.md#the-spike).

The spike passes when checks 1, 2, 3, 9 and 10 pass, and they all do. Checks 4 to 8 have no pass
mark: each records figures that a design needs.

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

The spike has two programs, both in [`host/imp-vz/`](../../../../host/imp-vz/):

- **The helper, `imp-vz`,** runs one VM and serves the control API from the
  [vz runner](../../macos/vz-runner.md#contracts) design on a unix socket.
- **The driver, `spike`,** starts helpers, calls their API, and talks to the guest agent through the
  helper's vsock socket. Its subcommands are listed at the top of
  [`spike/main.go`](../../../../host/imp-vz/spike/main.go).

Every guest has 2 vCPUs and these devices, all from Virtualization.framework:

- the user disk as `/dev/vda` and the system drive as `/dev/vdb`, both attached with full
  synchronization;
- one network card (NIC) on a `VZFileHandleNetworkDeviceAttachment`, which hands every frame to a
  socketpair, with the MAC `06:00:0a:00:00:02`;
- a vsock device, a `VZVirtioTraditionalMemoryBalloonDevice`, a virtio console and an entropy
  device.

The helper holds the socketpair's other end. A stub in the helper answers ARP and ICMP echo for the
gateway, `10.0.0.1`, and drops every other frame.

To get the guest parts:

1. Download the `arm64-guest` artifact of a CI run on main with
   `gh run download <run id> -n arm64-guest`. Expect: `Image-arm64` and `imp-system-arm64.squashfs`.
2. Build `images/base` with `docker build --platform linux/arm64`, and export a container of it with
   `docker export`.
3. In an arm64 Ubuntu container, extract the export to a folder, make an 8 GiB sparse file with
   `truncate -s 8G user.ext4`, and run `mkfs.ext4 -d <folder> user.ext4`.

[`run-spike.sh`](../../../../host/imp-vz/spike/run-spike.sh) runs checks 1, 2, 3, 4 and 6. The other
checks ran by hand with the driver's subcommands.

## Check 1: boot

The check asks whether a 1 GiB and a 4 GiB guest boot with the device set above. Both do, and the
guest agent answers its first ping 450 ms after the start call answers. `run-spike.sh` checks that
the user disk is mounted from `/dev/vda` and that `eth0` has the configured MAC.

## Checks 2 and 3: save, restore and resume

The checks ask whether a guest's processes survive a save and a restore in a new helper, and whether
vsock and the network work afterwards. They do.

In each run, the driver:

1. started a loop in the guest, in its own session, that adds 1 to a counter each second;
2. recorded the loop's PID, its count and the boot ID;
3. paused and saved the VM, and the helper wrote a `config` file beside the save file with the
   machine identifier and the device set;
4. killed the helper with `kill -9`;
5. started a new helper with that `config`, restored the save, and resumed the VM.

In all 7 restores the spike ran, the loop kept its PID and went on counting from where it stopped,
and the boot ID stayed the same. `run-spike.sh` waits 2 s after the resume and fails unless the
count has risen. The guest agent answered on vsock, and the guest pinged the gateway.

In one more run, the helper saved the VM and then resumed it in the same process, with no exit. The
guest kept running: the counter went from 22 before the save to 25 three seconds after the resume.

## Check 4: times

The check records the save and restore times for a 1 GiB and a 4 GiB guest.

| Guest                                 | Save file | Save          | Restore       |
| ------------------------------------- | --------- | ------------- | ------------- |
| 1 GiB, idle (2 runs)                  | 72 MiB    | 411 to 503 ms | 254 to 804 ms |
| 1 GiB, 450 MiB touched                | 528 MiB   | 824 ms        | 1,334 ms      |
| 4 GiB, idle                           | 95 MiB    | 1,447 ms      | 712 ms        |
| 4 GiB, holding 1.5 GiB of random data | 1,612 MiB | 3,247 ms      | 4,665 ms      |

Each time runs from the driver's API call to the helper's answer, and the file size is the space
`du` reports. The idle 1 GiB guest uses about 130 MiB. The two idle 1 GiB runs differ by 550 ms on
restore, so treat one run's time as rough. During the run of the 4 GiB guest holding 1.5 GiB, the
host had 3.4 of its 4 GiB of swap in use, which likely slowed that restore. No run on an idle host
compares it.

The save file's size follows the memory the guest touched, not its configured size: the idle 4 GiB
guest saves to 95 MiB. The restore call's time grows with the file's size.

## Check 5: which process holds the guest's RAM

The check asks which process holds the guest's memory and runs its vCPUs, and whether that process's
memory figure falls when the balloon takes memory back from the guest.

Virtualization.framework runs each guest in its own `com.apple.Virtualization.VirtualMachine`
process, called the guest process from here on. The helper read its own figures and the guest
process's figures with `proc_pid_rusage`. In the guest, a shell in the user's container, where the
guest agent runs commands with the guest's memory limit, filled 450 MiB of `/dev/shm` with random
data and deleted it. The driver then set the balloon's target to 400 MiB, and back to 1,024 MiB.

| Step                     | Helper footprint | Guest process footprint | Guest process resident |
| ------------------------ | ---------------- | ----------------------- | ---------------------- |
| Booted                   | 19 MiB           | 324 MiB                 | 256 MiB                |
| Guest holds 450 MiB      | 19 MiB           | 777 MiB                 | 720 MiB                |
| Guest deleted it         | 19 MiB           | 777 MiB                 | 721 MiB                |
| Balloon target 400 MiB   | 19 MiB           | 777 MiB                 | 273 MiB                |
| Balloon target 1,024 MiB | 19 MiB           | 777 MiB                 | 245 MiB                |

The guest process holds the guest's memory and runs its vCPUs: its CPU time rose from 0.57 s to 1.35
s over these steps, and the helper's stayed at 0.04 s.

The guest process's two figures each miss part of the guest's memory:

- `phys_footprint` rose as the guest touched memory and didn't fall in one balloon cycle. It read at
  or above the guest's use at every step. Right after the 4 GiB restore in check 4, it read 4,152
  MiB, 56 MiB above the guest's configured size.
- The resident size fell with the balloon. Right after the 4 GiB restore, while the host was
  swapping, it read 593 MiB for a guest holding 1.5 GiB. The spike didn't measure how much of the
  gap macOS had compressed or swapped.

The guest process's parent is `launchd`, so the helper can't find its guest process by its parent
PID. The helper lists the guest processes before it creates the VM and again after, and takes the
new one.

## Check 6: NIC swap

The check asks whether a running VM's NIC can switch to a new socketpair, which
[`imp-net`](../../macos/imp-net.md), impd's forwarder of guest traffic, needs when it restarts. It
can.

The helper made a new socketpair and set the running VM's `VZNetworkDevice.attachment` to a new
file-handle attachment on it, on the VM's dispatch queue. The guest pinged the gateway through the
new socketpair at once, with no change inside the guest.

Code-Hex/vz v3.8.0 has no binding for that property.
[`native.go`](../../../../host/imp-vz/native.go) reads the VM's Objective-C object and dispatch
queue out of the binding's unexported fields, and calls the framework itself.

## Check 7: RAM after a helper exits

The check asks how long a guest's RAM stays in use after its helper exits. Under 100 ms.

In one run, with the guest holding about 780 MiB, the driver killed the helper with `kill -9`, and
polled the guest process and the host's free pages every 70 ms. The guest process had exited by the
first poll, 7 ms after the kill. The host's free memory had risen by about 820 MiB by the second
poll, at 76 ms. The [vz runner](../../macos/vz-runner.md#lifetime) design ties admission, the step
in which impd reserves RAM for an imp, to the guest process's exit, not to a fixed delay, so the
timing sets no rule.

## Check 8: zero pages in a save file

The check asks whether a save file has runs of zero pages, whose blocks impd could free by punching
holes in the file. It has none, so punching would free nothing.

A 72 MiB save file holds no zero block of 4 KiB or 16 KiB, and `zlib` at level 1 can't shrink it. A
528 MiB save file holds no zero 4 KiB block either. Apple's `VZVirtualMachine.h` says why: each save
file "is protected by an encryption key that is tied to the host on which it is created". The same
header says a restore of a file from another host fails with a permission error, so a save file
never leaves its Mac.

## Check 9: clone after `fsfreeze`

The check asks whether a disk file cloned while the guest's filesystem is frozen mounts clean in a
second VM. It does.

The driver wrote a marker file to the user disk, sent the guest agent's `freeze`, which answered
`{"ok":true}`, cloned the disk file with `cp -c`, which calls `clonefile`, and sent `thaw`. The
clone of the 8 GiB file, holding 512 MiB of data, took 7 ms, too fast for the copy that `cp -c`
falls back to when it can't clone. `e2fsck -fn` on a copy of the clone found no errors and the state
`clean`. A second VM booted from the clone, mounted it with no journal recovery in its kernel log,
and read the marker.

## Check 10: the entitlement

The check asks whether a save works from a helper signed with only
`com.apple.security.virtualization`. It does: every save in this spike came from such a helper,
signed ad hoc, and none failed. The helper needs no private `com.apple.private.virtualization`
entitlement.

## What changes in the designs

The designs hold these rules from the spike:

- [vz runner](../../macos/vz-runner.md): admission stops counting a VM's memory once its guest
  process exits. The helper has a call for the NIC swap. A save file restores only on the Mac that
  wrote it, so a move between Macs boots the guest fresh.
- [Host resources](../../macos/host-resources.md): the macOS readers return the guest process's
  `phys_footprint`, which read at or above the guest's use at every step the spike measured, until a
  figure that falls with the balloon and still counts swapped pages is found. The resident size
  under-reports while the host swaps.
- [imp-net](../../macos/imp-net.md): after an `imp-net` restart, impd gives each running VM a new
  socketpair, and restarts no VM.
- [APFS storage](../../macos/apfs-storage.md): impd never punches holes in a save file.
- [vm runtime](../../vm-runtime.md): `VmRuntime.forks`, the call that saves a running VM's memory
  and restores it into a new VM, stays `null` on `vz` until a restore onto a disk at another path
  works and the vm runtime's settling test passes.

## Untested

- **A restore with another MAC.** Waking an imp keeps its MAC because impd uses the same inside
  address and MAC for every guest. The design needs only restores that keep the same MAC. See
  [inside link and outside addresses](../../../architecture/network/guest-networking.md#inside-link-and-outside-addresses).
- **A restore onto a disk file at another path.** A fork gives the guest a cloned disk at a new
  path, and then restores the save. Before building forks, run a restore whose `config` holds a
  clone of the disk at a new path.
- **A restore with another machine identifier.** Apple documents that it fails. The spike always
  reused the saved identifier.
- **A restore after a macOS update.** Apple's header says a restore can fail after an update. Until
  a run shows a restore across macOS builds, the `vz` backend boots the imp fresh when the macOS
  build differs from the one stored with the save file. The [vm runtime](../../vm-runtime.md) design
  stores it in `MemoryIdentity.hostBuild`.
- **Times on an idle host.** Every run shared the host with other apps, and the largest run hit
  swap. Rerun check 4 with at least 8 GiB free before setting a wake-time target.
