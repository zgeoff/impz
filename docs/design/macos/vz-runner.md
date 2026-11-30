# macOS: the vz runner

- **Status:** draft

A Virtualization.framework VM lives inside the process that made it, and Apple ships the framework
as a library that some program has to host. `imp-vz` is that program: a Go helper on
[Code-Hex/vz](https://github.com/Code-Hex/vz), one process per VM, which impd drives over a unix
socket as it drives Firecracker. The `vz` backend in the [vm runtime](../vm-runtime.md) is impd's
client for it. A spike proves that a Linux guest survives a save and a restore before any of this is
built.

## Shape

```mermaid
flowchart LR
  rt[VmRuntime] --> be[vz VmBackend]
  be -->|control.sock| helper[imp-vz]
  helper --> vm[VZVirtualMachine]
  helper -->|vsock CONNECT| agent[guest agent]
  impnet[imp-net] -->|socketpair end| helper
```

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
- `imp-vz` writes a pid file and the process start time into the VM's run directory, as
  Firecracker's launch does, so `findVms` proves the owner the same way.
- The guest agent's vsock handshake is Firecracker's: the client writes `CONNECT <port>\n` and the
  helper answers `OK <n>\n`.

## Constraints

### The VM

- The VM has a raw disk, the system drive, a vsock device, a balloon, a virtio console and one
  file-handle network attachment. It has no device that breaks a restore, such as the USB
  screen-coordinate pointer.
- `imp-vz` stores the VM's `VZGenericMachineIdentifier` beside the memory file. A restore that uses
  another identifier fails with VZErrorDomain code 12.
- The MAC is `GUEST_LINK.mac` for every guest, so a restore into another slot keeps a compatible
  configuration.
- A save writes one file, so a `vz` memory artifact has one part, `mem`.

### Lifetime

- `imp-vz` outlives impd. impd starts it detached and finds it again with `findVms` after a restart,
  as with Firecracker.
- When impd dies during a save, `imp-vz` finishes the save and leaves the VM paused. When impd dies
  during a restore, `imp-vz` finishes the restore and leaves the VM paused. `inspect` then reads
  `paused` or `loaded`.
- The helper's exit doesn't prove its RAM is free: Apple gives no timeline for freeing a crashed
  VM's memory. Admission keeps counting a VM's `memoryMib` for 5 s after its helper exits.

### Facets

- `hotplug` and `templates` are `null` on `vz`.
- `forks` is set once the spike shows that a VM resumes after a save. A save leaves the VM paused
  with its state unchanged.

## Decisions

- **One helper per VM.** A VM dies with its process, so a helper per VM keeps an impd restart from
  killing every imp.
- **Go on Code-Hex/vz.** It wraps save and restore from macOS 14, and it sits with the host's other
  Go helpers in CI and lint. A Rust binding gives no extra ability and adds a third toolchain.
- **The spike's code is the helper's first version.** It lives in `host/imp-vz/` from the start.

## Builder decides

- The helper's Go package layout and its error bodies.
- How the backend's TypeScript client is shared with Firecracker's.

## The spike

The spike runs on an Apple Silicon Mac with macOS 15. It passes when every check below holds, and
the results go in `docs/design/spikes/vz-save-restore/`.

1. A 1 GiB and a 4 GiB arm64 guest boot with the device set above.
2. Each is saved, its helper exits, and a new helper restores it. A guest process keeps its PID and
   its counter, and the boot ID is unchanged.
3. vsock and the network work after the restore.
4. The save and restore times are recorded for both sizes.
5. The footprint and CPU time of the helper and of the `com.apple.Virtualization.VirtualMachine`
   process are recorded before and after the guest frees memory. That shows which pid's figures
   track the guest.
6. A running VM's network attachment is replaced, which an `imp-net` restart needs.
7. The save is made from a helper signed with only `com.apple.security.virtualization`. One report
   says a save needs the private `com.apple.private.virtualization` entitlement and fails with
   `VZErrorInternal` without it. Tart, an ordinary signed app, saves and restores Linux guests, so
   the spike records which holds.

When check 7 fails, the spike tries a VMM on Hypervisor.framework in its place, the way Firecracker
runs on KVM. libkrun has no snapshots, and the projects that add them are young, so that path needs
its own design.

## Open questions

- **Does a Linux guest survive a save and a restore under Virtualization.framework?** The spike
  settles it. Until then, no `vz` work starts.
