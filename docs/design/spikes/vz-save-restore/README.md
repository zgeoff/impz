# Spike: vz save and restore

This spike checks that impd can sleep and wake imps, its guest VMs, on macOS. impd sleeps an idle
imp by saving the VM's memory to a file, and wakes it by restoring that file. On macOS, each VM runs
under Apple's Virtualization.framework in its own `imp-vz` helper process, as the
[vz runner](../../macos/vz-runner.md) design describes.

## Question

Can an `imp-vz` helper signed with only the public `com.apple.security.virtualization` entitlement
save a running arm64 Linux guest, and can a new helper restore it with its processes, its vsock link
to the guest agent and its network intact? Checks 1, 2, 3 and 10 of the
[vz runner's spike](../../macos/vz-runner.md#the-spike) ask that. The other checks measure:

- 4: save and restore times;
- 5: which process holds the guest's RAM, and whether its memory figure falls when the balloon
  device takes memory back from the guest;
- 6: whether a running VM's network card can switch to a new socketpair, which `imp-net`, impd's
  forwarder of guest traffic on macOS, needs after it restarts;
- 7: how soon the guest's RAM is free after its helper exits;
- 8: whether a save file has zero pages, which impd could punch out of the file to save disk space;
- 9: whether a disk file cloned while the guest's filesystem is frozen mounts clean.

## Answer

- A guest survives a save, a `kill -9` of its helper and a restore in a new helper, with only the
  public entitlement. A process in the guest keeps its PID and its state, and the boot ID stays the
  same. The guest agent answers on vsock, and the guest can ping its gateway.
- A restore of a guest with up to 450 MiB in use takes 0.25 to 1.3 s. A guest holding 1.5 GiB took
  4.7 s, on a host that was swapping. Restore time grows with the save file, whose size follows the
  memory the guest touched.
- The guest's RAM sits in its `com.apple.Virtualization.VirtualMachine` process. macOS's
  `phys_footprint` for that process didn't fall when the balloon took memory back, so impd can't use
  it to see what a balloon frees. A figure that can is still open.
- The helper switches a running VM's network card to a new socketpair by setting
  `VZNetworkDevice.attachment`, and the guest sees no change. impd never restarts a VM when
  `imp-net` restarts.
- The guest's RAM was free within 100 ms of its helper's exit. A clone taken while the guest's
  filesystem was frozen passed `e2fsck` and mounted with no journal recovery.
- A save file has no zero pages. Apple's header says why: it encrypts each save file with a key tied
  to the Mac that wrote it. The same header says a restore on another Mac fails.

Build the `vz` backend, impd's client for `imp-vz`, with the design changes in
[results.md](./results.md#what-changes-in-the-designs).

## Run it

On an Apple Silicon Mac with Go and Docker:

1. Put `Image-arm64`, `imp-system-arm64.squashfs` and `user.ext4` in one folder by the steps in
   [Setup](./results.md#setup).
2. Run the script with that folder and the guest's memory in MiB:

   ```sh
   host/imp-vz/spike/run-spike.sh <guest folder> 1024
   ```

   Expect: an `ok` line for each of checks 1, 2, 3 and 6, the times for check 4, then `passed`.

[results.md](./results.md) gives the method for the checks the script doesn't run.

## Results

[results.md](./results.md) holds the setup, every check's figures and the design changes.

## Untested

The spike never restored with another MAC address, another disk path or another machine identifier,
nor after a macOS update. [results.md](./results.md#untested) lists each one and what depends on it.
