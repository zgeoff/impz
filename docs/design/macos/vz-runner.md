# macOS: the vz runner

- **Status:** draft

A Virtualization.framework VM lives inside the process that made it, and Apple ships the framework
as a library that some program has to host. `imp-vz` is that program: a Go helper on
[Code-Hex/vz](https://github.com/Code-Hex/vz), one process per VM, which impd drives over a unix
socket as it drives Firecracker. The `vz` backend in the [vm runtime](../vm-runtime.md) is impd's
client for it. The [save and restore spike](../spikes/vz-save-restore/README.md) showed that a Linux
guest survives a save, its helper's exit and a restore in a new helper, and its code is the helper's
first version.

## Shape

```mermaid
flowchart LR
  rt[VmRuntime] --> be[vz VmBackend]
  be -->|control.sock| helper[imp-vz]
  helper --> vm[VZVirtualMachine]
  helper -->|vsock CONNECT| agent[guest agent]
  impnet[imp-net] -->|socketpair end| helper
```

## The spike

The spike passes when checks 1, 2, 3, 9 and 10 hold, and checks 4 to 8 record figures. It passed on
an Apple M4 with macOS 15.6.1, and [its results](../spikes/vz-save-restore/results.md) hold every
figure. Its code is in `host/imp-vz/`.

1. A 1 GiB and a 4 GiB arm64 guest boot with the device set below.
2. Each is saved, its helper exits, and a new helper restores it. A guest process keeps its PID and
   its counter, and the boot ID is unchanged. A saved VM also resumes in place and keeps running.
3. vsock and the network work after the restore.
4. The save and restore times are recorded for both sizes.
5. The footprint and CPU time of the helper and of the `com.apple.Virtualization.VirtualMachine`
   process are recorded before and after the guest frees memory. That shows which process's figures
   track the guest.
6. A running VM's network attachment is replaced, which an `imp-net` restart needs.
7. The time from a helper's exit until its RAM is free again is measured.
8. A save file is checked for runs of zero pages, and whether punching holes in them still restores.
9. A disk file cloned with `clonefile` right after a guest `fsfreeze` mounts clean in a second VM.
10. The save is made from a helper signed with only `com.apple.security.virtualization`. One report
    says a save needs the private `com.apple.private.virtualization` entitlement and fails with
    `VZErrorInternal` without it. Tart, an ordinary signed app, saves and restores Linux guests. The
    check passes when the save and the restore work.

## Contracts

```http
PUT /machine        {"vcpus":2,"memoryMib":2048,"kernel":"…/Image","cmdline":"console=hvc0 …","disks":[…],"mac":"06:00:0a:00:00:02","machineIdentifier":"…"}
PUT /actions        {"action":"start" | "pause" | "resume" | "stop"}
PUT /save           {"path":".../mem"}          → 204 once the save file is written; the VM stays paused
PUT /restore        {"path":".../mem"}          → 204 with the VM paused
GET /state          → {"phase":"launched" | "loaded" | "running" | "paused" | "gone"}
PUT /network        {}                         → 204 once the NIC runs on a new socketpair end from imp-net
GET /stats          → {"guestPid":41210,"footprintMib":812,"residentMib":604,"cpuTicks":40211} // the guest process's figures
GET /version        → {"helper":"7.13.0","macos":"15.2 (24C101)"}
```

- The calls mirror Firecracker's API, so the two backends' TypeScript clients share their shape.
- A repeated `PUT /machine` with the same spec answers 204, so impd can replay it after a restart.
- The `vz` backend writes the group record before it spawns `imp-vz`, as the vm runtime requires.
  `imp-vz` adds its pid and its audit token's pid version to the record at start, before it starts
  the VM.
- The guest agent's vsock handshake is Firecracker's: the client writes `CONNECT <port>\n` and the
  helper answers `OK <n>\n`.

## Constraints

### The VM

- The VM has a raw user disk, the system drive, a vsock device, a balloon, a virtio console and one
  file-handle network attachment. It has no device that breaks a restore, such as the USB
  screen-coordinate pointer.
- The user disk is the first block device and the system drive the second, so the guest sees
  `/dev/vda` and `/dev/vdb` as it does on Firecracker.
- Both disks attach with `VZDiskImageSynchronizationModeFull`, so a guest `fsfreeze` reaches the
  file before a clone.
- A `vz` memory artifact has two parts: `mem`, the save file, and `config`, which holds the VM's
  `VZGenericMachineIdentifier` and device set. A restore uses the identifier from `config`; another
  identifier fails with VZErrorDomain code 12. A published set carries both parts.
- The MAC is the lease link's MAC, so a restore into another slot keeps a compatible configuration.

### Lifetime

- `imp-vz` outlives impd. impd starts it detached and finds it again with `adoptVms` after a
  restart, as with Firecracker.
- When impd dies during a save or a restore, `imp-vz` finishes it and leaves the VM paused.
  `inspect` then reads `paused` or `loaded`.
- A separate `com.apple.Virtualization.VirtualMachine` process, the guest process, runs the guest
  and holds its memory. Its parent is `launchd`, so the helper finds it by listing those processes
  before it creates the VM and again after. The helper adds the guest process's pid and pid version
  to the group record.
- Admission counts a VM's `memoryMib` until the guest process in its group record exits, even after
  the helper exits.
- The helper calls every `VZVirtualMachine` method on the VM's dispatch queue, and never closes a
  descriptor that a `VZVirtioSocketConnection` owns. Code-Hex/vz v3.8.0 breaks both rules in its
  vsock calls.

### Optional features

- `hotplug` and `templates` are `null` on `vz`.
- `forks` stays `null` on `vz` until a restore onto a disk at another path works, the first of the
  [open questions](#open-questions), and the vm runtime's settling test passes.

### Memory files

- Apple encrypts each save file with a key tied to the Mac that wrote it, and a restore on another
  Mac fails. A `vz` memory artifact restores only on the Mac that wrote it, so a move between Macs
  carries the disk, and the guest boots fresh.
- The `vz` backend's `MemoryIdentity.hostBuild` holds the macOS build and the Mac's hardware UUID,
  so `findIncompatibility` reports a save from another Mac or another macOS build as `incompatible`.

## Decisions

- **One helper per VM.** A VM dies with its process, so a helper per VM keeps an impd restart from
  killing every imp.
- **Go on Code-Hex/vz.** It wraps save and restore from macOS 14, and it sits with the host's other
  Go helpers in CI and lint. A Rust binding gives no extra ability and adds a third toolchain.

## Builder decides

- The helper's Go package layout and its error bodies.
- How the helper sets `VZNetworkDevice.attachment` and keeps the vsock rules, which Code-Hex/vz
  v3.8.0 doesn't: patches upstream, or calls to the framework of its own, as the spike makes for the
  NIC.
- How the backend's TypeScript client is shared with Firecracker's.

## Open questions

- **Does a save restore onto a disk file at another path?** A fork restores a save with a cloned
  disk at a new path. A run of the spike's restore with a cloned disk settles it. Until then,
  `forks` stays `null` on `vz`.
