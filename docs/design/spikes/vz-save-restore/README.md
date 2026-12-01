# Spike: vz save and restore

impd, imp's host daemon, puts an idle imp to sleep by saving its VM's memory to a file, and wakes it
by restoring that file. On macOS, each VM runs under Apple's Virtualization.framework inside
`imp-vz`, a helper process with one VM each, as the [vz runner](../../macos/vz-runner.md) design
describes. This spike checks that a guest survives a save, its helper's exit and a restore in a new
helper, before anyone builds the `vz` backend, impd's client for `imp-vz`.

## Question

Can an `imp-vz` helper signed with only the public `com.apple.security.virtualization` entitlement
save a running arm64 Linux guest, and can a new helper restore it with its processes, its vsock link
to the guest agent and its network intact? The guest has the devices impd gives it: a vsock device,
a NIC whose frames travel on a socketpair (a file-handle attachment), and a memory balloon, which
takes memory back from a running guest.

It also measures what the [macOS designs](../../macos/README.md) need: save and restore times; which
process holds the guest's RAM; whether a running VM's NIC can switch to a new socketpair, as
`imp-net`, the macOS forwarder of guest frames, needs after a restart; how soon RAM is free after a
helper exits; whether a save file has zero pages to punch out; and whether a disk cloned during
`fsfreeze` mounts clean. The [vz runner](../../macos/vz-runner.md#the-spike) numbers these as checks
1 to 10.

## Answer

- A guest survives a save, a `kill -9` of its helper and a restore in a new helper, with only the
  public entitlement. A process in the guest keeps its PID and its state, and the boot ID stays the
  same. The guest agent answers on vsock, and the guest can ping its gateway. A VM saved and then
  resumed by the same helper keeps running.
- A restore of a guest with up to 450 MiB in use takes 0.25 to 1.3 s. A guest holding 1.5 GiB took
  4.7 s, on a host that was swapping. Restore time grows with the save file, whose size follows the
  memory the guest touched.
- The guest's RAM sits in its `com.apple.Virtualization.VirtualMachine` process, and the helper's
  own footprint stays at 19 MiB. That process's `phys_footprint` never falls when the balloon takes
  memory back, and the figure reads the guest's full size after a restore. impd needs another figure
  to see what a balloon frees.
- A running VM's NIC switches to a new socketpair with no change in the guest, so impd never
  restarts a VM when `imp-net` restarts. Code-Hex/vz, the Go binding the helper uses, lacks that
  call, so the helper calls the framework through cgo.
- The guest's RAM is free within 100 ms of its helper's exit. Apple encrypts a save file with a key
  tied to its Mac, so the file has no zero pages to punch, and it never restores on another Mac. A
  clone taken while the guest's filesystem is frozen passes `e2fsck` and mounts with no journal
  recovery.

Build the `vz` backend on Virtualization.framework, with the design changes in
[results.md](./results.md#what-changes-in-the-designs).

## Run it

On an Apple Silicon Mac with Go and Docker:

1. Put `Image-arm64`, `imp-system-arm64.squashfs` and `user.ext4` in one folder by the steps in
   [Setup](./results.md#setup).
2. Run the script with that folder and the guest's memory in MiB:

   ```sh
   host/imp-vz/spike/run-spike.sh <guest folder> 1024
   ```

   Expect: an `ok` line for each of checks 1, 2, 3 and 6, the save and restore times for check 4,
   then `passed`.

## Results

[results.md](./results.md) holds the setup, every check's figures and the design changes.

## Untested

The spike never restored with another MAC, another disk path or another machine identifier, nor
after a macOS update. [results.md](./results.md#untested) lists each one and what depends on it.
