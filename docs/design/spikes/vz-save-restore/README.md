# Spike: vz save and restore

This spike checks that an arm64 Linux guest under Apple's Virtualization.framework survives a save,
the exit of the process that ran it, and a restore in a new process. impd on macOS needs that for
sleep and wake, so the [vz runner](../../macos/vz-runner.md) design waits on it. The spike's helper
and driver are the first version of `imp-vz`, in [`host/imp-vz/`](../../../../host/imp-vz/).

## Question

Can an `imp-vz` helper signed with only `com.apple.security.virtualization` save a running guest
with vsock, a file-handle NIC and a balloon, and can a new helper restore it with its processes,
vsock and network intact? Along the way, the spike measures what the
[macOS designs](../../macos/README.md) left open: save and restore times, which process holds the
guest's RAM, a NIC swap on a running VM, RAM release after a helper exits, zero pages in a save
file, and a disk clone after `fsfreeze`.

## Answer

- A guest survives a save, a `kill -9` of its helper and a restore in a new helper, with only
  `com.apple.security.virtualization`. A process in the guest keeps its PID and its state, the boot
  ID stays the same, and the agent's vsock and the network answer. A saved VM also resumes in place.
- A restore takes 0.25 to 1.3 s for a guest with up to 450 MiB in use, and 4.7 s for 1.5 GiB on a
  host that was swapping. Its time grows with the save file, which holds only the guest's touched
  pages, compressed.
- The guest's RAM sits in its `com.apple.Virtualization.VirtualMachine` process, and the helper's
  own footprint stays at 19 MiB. That process's `phys_footprint` never falls when the balloon
  reclaims memory, and it reads the full guest size after a restore.
- A running VM's NIC takes a new socketpair, so an `imp-net` restart needs no VM restart.
  Code-Hex/vz has no binding for it, so the helper calls the framework through cgo.
- Within 100 ms of a helper's exit, its guest process is gone and its RAM is free. A save file holds
  no zero pages to punch. A `clonefile` of a disk taken during `fsfreeze` passes `e2fsck` and mounts
  with no journal recovery.

The `vz` backend can go ahead on Virtualization.framework, with the design changes in
[results.md](./results.md#what-changes-in-the-designs).

## Run it

On an Apple Silicon Mac with Go and Docker, put `Image-arm64`, `imp-system-arm64.squashfs` and
`user.ext4` in one folder by the steps in [Setup](./results.md#setup), then run:

```sh
host/imp-vz/spike/run-spike.sh <guest folder> 1024
```

Expect: `ok` lines for checks 1, 2, 3 and 6, then `passed`.

## Results

[results.md](./results.md) holds the setup, every check's figures and the design changes.

## Untested

The spike never restored with another MAC, another disk path or another machine identifier, nor on
another Mac or macOS build. [results.md](./results.md#untested) lists each one and what depends on
it.
