# macOS: the vz runner

- **Status:** draft

A Virtualization.framework VM lives inside the process that made it, and Apple ships the framework
as a library that some program has to host. `imp-vz` is that program: a Go helper on
[Code-Hex/vz](https://github.com/Code-Hex/vz), one process per VM, which impd drives over a unix
socket as it drives Firecracker. The `vz` backend in the [vm runtime](../vm-runtime.md) is impd's
client for it. Before building the backend, run a spike that proves a Linux guest survives a save
and a restore, and keep the spike's code as the helper's first version.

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

The spike runs on an Apple Silicon Mac with macOS 15. It passes when checks 1, 2, 3, 9 and 10 hold,
and the spike records what checks 4 to 8 measure. The results go in
`docs/design/spikes/vz-save-restore/`. Its code is the helper's first version, in `host/imp-vz/`.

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

When check 10 fails, the `vz` backend can't ship, and a VMM on Hypervisor.framework takes its place,
the way Firecracker runs on KVM. libkrun has no snapshots, and the projects that add them are young,
so that path needs its own design.

## Contracts

```http
PUT /machine        {"vcpus":2,"memoryMib":2048,"kernel":"…/Image","cmdline":"console=hvc0 …","disks":[…],"machineIdentifier":"…"}
PUT /actions        {"action":"start" | "pause" | "resume" | "stop"}
PUT /save           {"path":".../mem"}          → 204 once the save file is written; the VM stays paused
PUT /restore        {"path":".../mem"}          → 204 with the VM paused
GET /state          → {"phase":"launched" | "loaded" | "running" | "paused" | "gone"}
GET /stats          → {"footprintMib":812,"cpuTicks":40211}
GET /version        → {"helper":"7.13.0","macos":"15.2 (24C101)","framework":"…"}
```

- The calls mirror Firecracker's API, so the two backends' TypeScript clients share their shape.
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
- A helper's exit doesn't prove its RAM is free: Apple gives no timeline for freeing a VM's memory.
  Admission keeps counting a VM's `memoryMib` after its helper exits, for as long as check 7 of the
  spike measures.

### Optional features

- `hotplug` and `templates` are `null` on `vz`.
- `forks` is set once check 2 of the spike shows that a VM resumes after a save. Arbitrary memory
  forks still wait for the vm runtime's settling test. A save leaves the VM paused with its state
  unchanged.

## Decisions

- **One helper per VM.** A VM dies with its process, so a helper per VM keeps an impd restart from
  killing every imp.
- **Go on Code-Hex/vz.** It wraps save and restore from macOS 14, and it sits with the host's other
  Go helpers in CI and lint. A Rust binding gives no extra ability and adds a third toolchain.

## Builder decides

- The helper's Go package layout and its error bodies.
- How the backend's TypeScript client is shared with Firecracker's.

## Open questions

- **Does a Linux guest survive a save and a restore under Virtualization.framework, with no private
  entitlement?** The spike settles it. Until then, start no work on the `vz` backend, `imp-net`, the
  APFS backend or the macOS readers beyond the spike.
